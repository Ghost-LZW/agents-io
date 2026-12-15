import { FakeLink, enrolled, hello, newHost, FakeLog } from '../../../harness/remote/test/helpers.js';
import { RemoteSession } from '../../../harness/remote/src/session.js';
import { evFrame, paneWake } from '../../executor/src/bindings.js';
import { TaskReceipts, type AgyEvent } from '../../executor/src/task-receipts.js';
import { PaneInput } from '../../executor/src/observe/input.js';
import { AgyTranscriptParser } from '../../executor/src/observe/parse-agy.js';

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  ADMIN_ENDPOINTS,
  ADMIN_WS_BEARER_PREFIX,
  ADMIN_WS_SUBPROTOCOL,
  CLIENT_KEY_SCOPES,
  EXEC_HOST_FEATURES,
  ExecEv,
  check,
  ClientsKeyResult,
  ClientsListResult,
  PROTOCOL_VERSION,
  errors,
  ServerFrame,
  SessionHistoryAnswer,
  type ClientKeyScope,
  type HarnessAdapter,
  type HarnessPlace,
  type ModuleManifest,
  type PlacementMachine,
} from '@agents-io/protocol';
import { LocalClient, ModuleRegistry, readTokenFile, tokenPath, type GatewayOptions } from '@agents-io/kernel';
import { FakeHarness } from '@agents-io/testkit';
import { builtinModules } from '../src/bundle.js';
import { main as cliMain } from '../src/cli.js';
import { Gateway, loadConfig } from '../src/defaults.js';
import { Tenants } from '../src/tenants.js';
import { cleanups, daemon, tmp, until } from './helpers.js';

const KEY_RE = /^aioc_[a-z0-9][a-z0-9.-]{0,63}_[A-Za-z0-9_-]{43}$/;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

interface WsConn {
  ws: WebSocket;
  ask(frame: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>;
  closed: Promise<{ code: number; reason: string }>;
  close(): void;
}

function wsUrlOf(httpUrl: string, suffix = '/ws'): string {
  return httpUrl.replace(/^http/, 'ws') + suffix;
}

function connectWs(
  url: string,
  opts: { token?: string; viaSubprotocol?: boolean; headers?: Record<string, string> } = {},
): Promise<WsConn> {
  return new Promise((resolve, reject) => {
    const protocols = opts.viaSubprotocol && opts.token
      ? [ADMIN_WS_SUBPROTOCOL, ADMIN_WS_BEARER_PREFIX + opts.token]
      : [ADMIN_WS_SUBPROTOCOL];
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.token && !opts.viaSubprotocol) headers.Authorization = `Bearer ${opts.token}`;
    const ws = new WebSocket(url, protocols, { headers });
    let seq = 0;
    const pending = new Map<string, (r: Record<string, unknown>) => void>();
    const closed = new Promise<{ code: number; reason: string }>((res) => {
      ws.once('close', (code, reason) => {
        for (const [, fn] of pending) fn({ ok: false, error: { code: 'disconnected', message: 'closed' } });
        pending.clear();
        res({ code, reason: reason.toString('utf8') });
      });
    });
    ws.on('message', (data) => {
      const f = JSON.parse(data.toString()) as Record<string, unknown>;
      if (f.type === 'result' && typeof f.id === 'string') {
        const fn = pending.get(f.id);
        if (fn) {
          pending.delete(f.id);
          fn(f);
        }
      }
    });
    ws.once('open', () => {
      const conn: WsConn = {
        ws,
        closed,
        close: () => ws.close(),
        ask: (frame, timeoutMs = 5000) =>
          new Promise((res, rej) => {
            const id = `q_${++seq}`;
            const t = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`ws timeout waiting for ${String(frame.type)}`));
            }, timeoutMs);
            t.unref?.();
            pending.set(id, (r) => {
              clearTimeout(t);
              res(r);
            });
            ws.send(JSON.stringify({ v: PROTOCOL_VERSION, id, ...frame }));
          }),
      };
      cleanups.push(() => {
        if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.terminate();
      });
      resolve(conn);
    });
    ws.once('unexpected-response', (_req, res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        reject(Object.assign(new Error(`HTTP ${res.statusCode}: ${body}`), { status: res.statusCode, body }));
      });
    });
    ws.once('error', (err) => reject(err));
  });
}

async function runAio(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => out.push(args.map(String).join(' '));
  console.error = (...args: unknown[]) => err.push(args.map(String).join(' '));
  try {
    const code = await cliMain(argv, { ...process.env, AIO_SOCKET: undefined, AIO_CONFIG: undefined, AIO_TENANT: undefined });
    return { code, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

function dumpSqlite(path: string): string {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    return tables
      .map((t) => JSON.stringify(db.prepare(`SELECT * FROM "${t}"`).all(), (_k, v) => (typeof v === 'bigint' ? String(v) : v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : v)))
      .join('\n');
  } finally {
    db.close();
  }
}

function allFilesContent(dir: string): string {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (statSync(p).isFile()) out.push(readFileSync(p).toString('latin1'));
    }
  };
  walk(dir);
  return out.join('\n');
}

/** Fake remote machines placement module for testing machine/harness/cwd bounds. */
/** `catalog`: the boxes' executors list these model names (feature `models`), each resolved there with its `profile` (a settings name). */
function fakeRemoteBoxes(names: string[], o: { catalog?: { name: string; harness: string; profile?: string }[] } = {}) {
  const fake = new FakeHarness();
  const machines: PlacementMachine[] = names.map((name) => ({
    name,
    self: false,
    hostname: `${name}.example`,
    state: 'ready',
    kinds: ['claude-code', 'codex'],
    defaultCwd: '/remote/work',
    instances: [
      { target: 'cc', kind: 'claude-code' },
      { target: 'cx', kind: 'codex' },
    ],
    features: o.catalog ? ['query', 'models'] : ['query'],
    observed: [],
  }));
  const mod: ModuleManifest = {
    id: 'fake-remote-boxes',
    kind: 'feature',
    setup: () => ({
      placement: {
        machines: () => machines,
        adapterFor: (m: string, target: string, x: { cwdOf(key: string): string | undefined }): HarnessAdapter => ({
          id: `@${m}/${target}`,
          probe: () => fake.probe(),
          open: (args) => fake.open(args),
          placeOf: (key: string): HarnessPlace => ({
            machine: m,
            machineId: `m_${m.padEnd(20, 'a')}`,
            hostname: `${m}.example`,
            target,
            kind: target === 'cx' ? 'codex' : 'claude-code',
            ...(x.cwdOf(key) !== undefined ? { cwd: x.cwdOf(key)! } : {}),
          }),
        }),
        query: async (_m: string, op: string, body: Record<string, unknown>) => {
          if (op === 'models.list') return { source: { state: 'ok' }, models: (o.catalog ?? []).map((e) => ({ ...e, ready: true })) };
          const e = o.catalog?.find((x) => x.name === body.namedModel);
          return {
            cwd: typeof body.cwd === 'string' ? body.cwd : '/remote/work',
            ...(e ? { model: { name: e.name, harness: e.harness, ready: true, envKeys: [], ...(e.profile !== undefined ? { profile: e.profile } : {}) } } : {}),
          };
        },
      },
    }),
  };
  return { machines, mod };
}

describe('scoped client keys (CK-1..CK-4)', () => {
  it('session.history verifies pane readiness on the authorized full wire only #CK-2 #CK-3 #DL-7', async () => {
    const w = await daemon({ console: true, raw: {
      harnesses: { cx: { use: 'codex' } },
      agents: { worker: { harness: 'cx', sessionParams: { cwdRoots: ['work'], envKeys: [] } } },
      defaultAgent: 'worker',
    } });
    const host = await w.host();
    const connect = async (name: string, scopes: ClientKeyScope[]) =>
      connectWs(wsUrlOf(w.gw.console!.url), { token: (await host.clientsKey(name, 'issue', { scopes })).key! });
    const launcher = await connect('launcher', ['sessions:create', 'sessions:read']);
    const created = await launcher.ask({ type: 'session.create', opId: 'launch', agent: 'worker' });
    expect(created).toMatchObject({ ok: true });
    const { sessionKey } = created.value as { sessionKey: string };
    const { log } = w.gw.hub;
    const base = { ts: 1, level: 'primary', audience: 'status', durability: 'durable', harness: 'cx', generation: 1 } as const;
    const nativeId = 'machine/original';
    const observe = { origin: 'pane', pane: { mux: 'herdr', server: 'work', id: 'p1' },
      input: 'pane', interrupt: 'keys', answers: 'screen', fidelity: 'transcript' };
    const bound = { ...base, body: { t: 'session.bound', nativeId, observe } } as const;
    const fill = (through: number) => {
      while (log.head(sessionKey) < through) log.append(sessionKey, { ...base, body: { t: 'usage', usage: {} } });
    };
    w.gw.hub.batch(() => {
      fill(6);
      log.append(sessionKey, bound);
      log.append(sessionKey, bound);
      log.append(sessionKey, { ...base, visibility: 'internal', level: 'debug', audience: 'internal',
        body: { t: 'session.ready', nativeId, model: 'never-forward-this' } });
      log.append(sessionKey, { ...base, turnId: 'turn', body: { t: 'input.consumed', turnId: 'turn', inputIds: ['input'] } });
      fill(139);
      log.append(sessionKey, { ...bound, generation: 2 });
    });

    const frame = { type: 'session.history', sessionKey, limit: 200, tier: 'full' } as const;
    const request = { ...frame, verifyReadiness: true };
    const plain = (await launcher.ask(frame)).value as SessionHistoryAnswer;
    expect(plain.events).toHaveLength(139);
    expect(plain.events.slice(6, 9).map(e => e.seq)).toEqual([7, 8, 10]);
    expect(plain).not.toHaveProperty('verifiedReadyBefore');
    const reply = await launcher.ask(request);
    expect(reply.value).toEqual({ ...plain, verifiedReadyBefore: [10] });
    expect(check(ServerFrame, reply)).toBe(true);
    expect(check(SessionHistoryAnswer, reply.value)).toBe(true);
    expect(check(SessionHistoryAnswer, { ...plain, verifiedReadyBefore: ['10'] })).toBe(false);
    expect(JSON.stringify(reply)).not.toContain('never-forward-this');
    expect(await host.sessionHistory(sessionKey, { tier: 'full', verifyReadiness: true })).toEqual(reply.value);
    expect((await launcher.ask({ ...request, before: 11, limit: 1 })).value).toEqual({
      sessionKey, events: [plain.events[8]], from: 8, more: true, verifiedReadyBefore: [10],
    });
    for (const change of [{ tier: undefined }, { tier: 'card' }, { verifyReadiness: false }, { before: 10 }, { limit: 1 }]) {
      const other = await launcher.ask({ ...request, ...change });
      expect(other.ok).toBe(true);
      expect(other.value).not.toHaveProperty('verifiedReadyBefore');
    }
    expect(await launcher.ask({ ...request, verifyReadiness: 'true' })).toMatchObject({ ok: false, error: { code: 'invalid_frame' } });
    expect(w.gw.sessionHistoryExternal(sessionKey, request)).toEqual({ events: plain.events, more: false });
    expect(await w.gw.callMethod(frame.type, request, w.gw.localOrigin(sessionKey))).toEqual({ ok: true, value: plain });
    const subscription = await host.subscribe({ sessionKey, tier: 'full', fromSeq: 6 });
    const replay = [];
    for await (const event of subscription) {
      replay.push(event);
      if (event.seq >= 10) break;
    }
    await subscription.close();
    expect(replay).toEqual(plain.events.slice(6, 9));
    for (const other of [await connect('foreign', ['sessions:read']), await connect('no-read', [])]) {
      expect(await other.ask(request)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    }
  });

  it('CLI creates, lists, rotates and revokes with --json; only SHA-256 is stored; secret never logged/listed/persisted; rotate & revoke close live /ws connections and survive restart #CK-1 #CK-4', async () => {
    const logs: string[] = [];
    const logger = (level: string, msg: string, data?: unknown) => {
      logs.push(`${level} ${msg} ${data === undefined ? '' : JSON.stringify(data)}`);
    };
    const w = await daemon({ console: true, gateway: { logger } });
    const sock = w.config.socketPath;
    const wsUrl = wsUrlOf(w.gw.console!.url);

    // 1. Issue via host CLI with --json.
    const created = await runAio([
      'client',
      'key',
      'alpha',
      '--socket',
      sock,
      '--scope',
      'machines:read,models:read',
      '--label',
      'automation',
      '--json',
    ]);
    expect(created.code, created.stderr).toBe(0);
    const issued = JSON.parse(created.stdout) as {
      client: string;
      op: string;
      key: string;
      keyId: string;
      scopes: string[];
      label: string;
      createdAt: number;
      closed: number;
    };
    expect(errors(ClientsKeyResult, issued)).toEqual([]);
    expect(issued.client).toBe('alpha');
    expect(issued.op).toBe('issue');
    expect(issued.key).toMatch(KEY_RE);
    expect(issued.keyId).toBe(sha(issued.key).slice(0, 12));
    expect(issued.scopes).toEqual(['machines:read', 'models:read']);
    expect(issued.label).toBe('automation');
    expect(issued.closed).toBe(0);

    // 2. Connect two live /ws clients: one via Authorization header, one via subprotocol.
    const c1 = await connectWs(wsUrl, { token: issued.key });
    const c2 = await connectWs(wsUrl, { token: issued.key, viaSubprotocol: true });
    expect(await c1.ask({ type: 'machines' })).toMatchObject({ ok: true });
    expect(await c2.ask({ type: 'models' })).toMatchObject({ ok: true });

    // 3. List via CLI with --json: shows metadata and connections=2, NEVER the secret or full hash.
    const listedRes = await runAio(['client', 'list', '--socket', sock, '--json']);
    expect(listedRes.code).toBe(0);
    const listed = JSON.parse(listedRes.stdout) as { clients: Array<Record<string, unknown>> };
    expect(errors(ClientsListResult, listed)).toEqual([]);
    expect(listed.clients).toHaveLength(1);
    expect(listed.clients[0]).toMatchObject({
      id: 'alpha',
      keyId: issued.keyId,
      scopes: ['machines:read', 'models:read'],
      label: 'automation',
      connections: 2,
    });
    expect(listedRes.stdout).not.toContain(issued.key);
    expect(listedRes.stdout).not.toContain(sha(issued.key));

    // Secret is absent from SQLite, every file on disk, and every daemon log line.
    expect(dumpSqlite(w.config.logPath)).not.toContain(issued.key);
    expect(allFilesContent(w.dir)).not.toContain(issued.key);
    expect(logs.join('\n')).not.toContain(issued.key);

    // 4. Rotate via CLI with --json: closes both live /ws connections immediately.
    const rotatedRes = await runAio(['client', 'rotate', 'alpha', '--socket', sock, '--json']);
    expect(rotatedRes.code).toBe(0);
    const rotated = JSON.parse(rotatedRes.stdout) as {
      client: string;
      op: string;
      key: string;
      keyId: string;
      closed: number;
      scopes: string[];
    };
    expect(errors(ClientsKeyResult, rotated)).toEqual([]);
    expect(rotated.key).toMatch(KEY_RE);
    expect(rotated.key).not.toBe(issued.key);
    expect(rotated.closed).toBe(2);
    expect(rotated.scopes).toEqual(['machines:read', 'models:read']);
    await expect(c1.closed).resolves.toBeDefined();
    await expect(c2.closed).resolves.toBeDefined();

    // Old key fails reconnect; new key succeeds.
    await expect(connectWs(wsUrl, { token: issued.key })).rejects.toMatchObject({ status: 401 });
    const c3 = await connectWs(wsUrl, { token: rotated.key });
    expect(await c3.ask({ type: 'machines' })).toMatchObject({ ok: true });

    // 5. Persistence across daemon restart: rotated key still works after stop + restart on same dir.
    c3.close();
    await c3.closed;
    await w.stop();
    const w2 = await daemon({ dir: w.dir, console: true, gateway: { logger } });
    const wsUrl2 = wsUrlOf(w2.gw.console!.url);
    const c4 = await connectWs(wsUrl2, { token: rotated.key });
    expect(await c4.ask({ type: 'machines' })).toMatchObject({ ok: true });

    // 6. Revoke via CLI with --json: closes live connection immediately and rejects future connects.
    const revokedRes = await runAio(['client', 'revoke', 'alpha', '--socket', w2.config.socketPath, '--json']);
    expect(revokedRes.code).toBe(0);
    const revoked = JSON.parse(revokedRes.stdout) as { client: string; op: string; revoked: boolean; closed: number };
    expect(errors(ClientsKeyResult, revoked)).toEqual([]);
    expect(revoked).toEqual({ client: 'alpha', op: 'revoke', revoked: true, closed: 1 });
    await expect(c4.closed).resolves.toBeDefined();
    await expect(connectWs(wsUrl2, { token: rotated.key })).rejects.toMatchObject({ status: 401 });

    // Secret still never appeared in logs, SQLite, or files.
    expect(logs.join('\n')).not.toContain(rotated.key);
    expect(dumpSqlite(w2.config.logPath)).not.toContain(rotated.key);
    expect(allFilesContent(w2.dir)).not.toContain(rotated.key);
  });

  it('enforces explicit scope allowlist: zero-scope key can do nothing, and every one of the 9 scopes is allowed when granted and refused naming the missing scope when omitted #CK-2', async () => {
    const workDir = tmp('aio-ck-scopes-work-');
    writeFileSync(join(workDir, 'hello.txt'), 'hello from workspace\n');
    const raw = {
      harnesses: {
        cc: { use: 'claude-code', run: { model: 'sonnet' } },
      },
      agents: {
        dev: {
          harness: 'cc',
          cwd: workDir,
          sessionParams: { cwdRoots: [workDir], envKeys: [], models: '*' },
        },
      },
      defaultAgent: 'dev',
    };
    const w = await daemon({ raw, console: true });
    const wsUrl = wsUrlOf(w.gw.console!.url);
    const h = await w.host();

    // 1. Zero-scope key: cannot do ANYTHING.
    const noneKey = (await h.clientsKey('empty', 'issue', { scopes: [] })).key!;
    const noneWs = await connectWs(wsUrl, { token: noneKey });
    for (const [frame, missing] of [
      [{ type: 'machines' }, 'machines:read'],
      [{ type: 'models' }, 'models:read'],
      [{ type: 'session.create', opId: 'op-none-create' }, 'sessions:create'],
      [{ type: 'sessions' }, 'sessions:read'],
      [{ type: 'session.files', sessionKey: 's:dev:1' }, 'sessions:files'],
      [{ type: 'blob.put', base64: Buffer.from('x').toString('base64') }, 'blobs:put'],
      [{ type: 'wait.list' }, 'waits'],
      [{ type: 'session.tell', target: 'owner', line: 'hi' }, 'tell:owner'],
      [{ type: 'session.archive', sessionKey: 's:dev:1' }, 'sessions:control'],
    ] as Array<[Record<string, unknown>, ClientKeyScope]>) {
      const r = await noneWs.ask(frame);
      expect(r, JSON.stringify(frame)).toMatchObject({
        ok: false,
        error: { code: 'forbidden', detail: { reason: 'missing_scope', requiredScope: missing } },
      });
      expect((r.error as { message: string }).message).toContain(missing);
    }
    // Even metadata frames like client.features and caller.whoami are forbidden on a scoped client key.
    expect(await noneWs.ask({ type: 'client.features' })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await noneWs.ask({ type: 'caller.whoami' })).toMatchObject({ ok: false, error: { code: 'forbidden' } });

    // 2. Full-scope key to create a session and test every single one of the 9 scopes allowed.
    const allKey = (await h.clientsKey('all', 'issue', { scopes: [...CLIENT_KEY_SCOPES] })).key!;
    const allWs = await connectWs(wsUrl, { token: allKey });

    // Scope 1: machines:read
    expect(await allWs.ask({ type: 'machines' })).toMatchObject({ ok: true });

    // Scope 2: models:read
    expect(await allWs.ask({ type: 'models' })).toMatchObject({ ok: true });

    // Scope 7: blobs:put (single-frame + multipart)
    const blobBytes = Buffer.from('attachment payload');
    const blobPut = await allWs.ask({ type: 'blob.put', base64: blobBytes.toString('base64'), mime: 'text/plain', name: 'brief.txt' });
    expect(blobPut).toMatchObject({ ok: true, value: { ref: `sha256:${sha(blobBytes.toString('utf8'))}`, size: blobBytes.byteLength } });
    const uploadedRef = (blobPut.value as { ref: string }).ref;
    const part1 = await allWs.ask({ type: 'blob.put', base64: Buffer.from('part-1-').toString('base64'), part: { upload: 'u1', offset: 0 } });
    expect(part1).toMatchObject({ ok: true, value: { upload: 'u1', received: 7 } });
    const part2 = await allWs.ask({ type: 'blob.put', base64: Buffer.from('part-2').toString('base64'), part: { upload: 'u1', offset: 7, last: true } });
    expect(part2).toMatchObject({ ok: true, value: { size: 13 } });

    // Scope 3: sessions:create (attaching its own uploaded blob!)
    const created = await allWs.ask({
      type: 'session.create',
      opId: 'op-all-1',
      agent: 'dev',
      cwd: workDir,
      input: {
        content: [
          { type: 'text', text: 'hello' },
          { type: 'file', ref: uploadedRef, mime: 'text/plain', name: 'brief.txt' },
        ],
      },
    });
    expect(created).toMatchObject({ ok: true, value: { created: true } });
    const sk = (created.value as { sessionKey: string }).sessionKey;
    await until(() => w.gw.hub.log.read(sk, 0).some((e) => e.body.t === 'turn.completed'));

    // Scope 4: sessions:read
    expect(await allWs.ask({ type: 'sessions' })).toMatchObject({ ok: true, value: [expect.objectContaining({ sessionKey: sk })] });
    expect(await allWs.ask({ type: 'sessions.past' })).toMatchObject({ ok: true });
    expect(await allWs.ask({ type: 'session.info', sessionKey: sk })).toMatchObject({ ok: true });
    expect(await allWs.ask({ type: 'session.history', sessionKey: sk })).toMatchObject({ ok: true });
    expect(await allWs.ask({ type: 'session.read', target: { session: sk } })).toMatchObject({ ok: true });
    expect(await allWs.ask({ type: 'session.config', sessionKey: sk })).toMatchObject({ ok: true });
    expect(await allWs.ask({ type: 'requests.list', sessionKey: sk })).toMatchObject({ ok: true, value: { requests: [] } });
    expect(await allWs.ask({ type: 'command', command: { type: 'subscribe', sessionKey: sk, tier: 'full' } })).toMatchObject({ ok: true });
    expect(await allWs.ask({ type: 'command', command: { type: 'unsubscribe', sessionKey: sk } })).toMatchObject({ ok: true });

    // Scope 5: sessions:control
    expect(await allWs.ask({ type: 'command', command: { type: 'input', sessionKey: sk, mode: 'queue', input: { content: [{ type: 'text', text: 'second' }] } } })).toMatchObject({ ok: true });
    expect(await allWs.ask({ type: 'session.rename', sessionKey: sk, title: 'renamed' })).toMatchObject({ ok: true });
    expect(await allWs.ask({ type: 'session.config.set', opId: 'cfg-1', sessionKey: sk, model: null })).toMatchObject({ ok: true });
    expect(await allWs.ask({ type: 'session.archive', sessionKey: sk, archived: true, close: false })).toMatchObject({ ok: true });
    expect(await allWs.ask({ type: 'session.archive', sessionKey: sk, archived: false })).toMatchObject({ ok: true });

    // Scope 6: sessions:files
    expect(await allWs.ask({ type: 'session.files', sessionKey: sk })).toMatchObject({ ok: true });
    expect(await allWs.ask({ type: 'session.fs.list', sessionKey: sk })).toMatchObject({ ok: true });
    expect(await allWs.ask({ type: 'session.fs.read', sessionKey: sk, path: 'hello.txt' })).toMatchObject({ ok: true, value: { content: 'hello from workspace' } });
    expect(await allWs.ask({ type: 'session.fs.find', sessionKey: sk, query: 'hello' })).toMatchObject({ ok: true });
    expect(await allWs.ask({ type: 'session.git.status', sessionKey: sk })).toMatchObject({ ok: true });

    // Scope 8: waits
    const addedWait = await allWs.ask({ type: 'wait.add', child: { sessionKey: sk } });
    expect(addedWait).toMatchObject({ ok: true, value: { waiter: { person: 'client:all', route: 'none' } } });
    const waitId = (addedWait.value as { id: string }).id;
    expect(await allWs.ask({ type: 'wait.list' })).toMatchObject({ ok: true, value: [expect.objectContaining({ id: waitId })] });
    expect(await allWs.ask({ type: 'wait.remove', waitId })).toMatchObject({ ok: true });
    expect(await allWs.ask({ type: 'wait.resume', waitId })).toMatchObject({ ok: true });
    expect(await allWs.ask({ type: 'notices.read' })).toMatchObject({ ok: true, value: { person: 'client:all' } });
    expect(await allWs.ask({ type: 'notices.ack', upTo: 0 })).toMatchObject({ ok: true });
    // Cannot name owner or a channel route as waiter.
    expect(await allWs.ask({ type: 'wait.add', child: { sessionKey: sk }, waiter: { person: 'fake:alice', route: 'owner' } })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await allWs.ask({ type: 'wait.add', child: { sessionKey: sk }, waiter: { person: 'client:all', route: 'owner' } })).toMatchObject({ ok: false, error: { code: 'forbidden' } });

    // Scope 9: tell:owner (uses hardened IR-7 owner letter path)
    const letterRes = await allWs.ask({ type: 'session.tell', target: 'owner', line: 'nightly build finished cleanly', clientId: 'ltr-1' });
    expect(letterRes).toMatchObject({ ok: true, value: { delivery: 'delivered' } });
    // Owner feed received the letter with code 'tell'.
    const ownerNotices = w.gw.waits.readFor('fake:alice', { all: true }).notices;
    expect(ownerNotices.some((n) => n.block.code === 'tell' && n.block.text === 'nightly build finished cleanly')).toBe(true);
    // Hardened letter caps: body refused, >200 chars refused, spoofing from refused, non-owner target refused.
    expect(await allWs.ask({ type: 'session.tell', target: 'owner', line: 'ok', body: 'too long' })).toMatchObject({ ok: false, error: { code: 'bad_request' } });
    expect(await allWs.ask({ type: 'session.tell', target: 'owner', line: 'x'.repeat(201) })).toMatchObject({ ok: false, error: { code: 'bad_request' } });
    expect(await allWs.ask({ type: 'session.tell', target: 'owner', line: 'spoof', from: 'session:other' })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await allWs.ask({ type: 'session.tell', target: sk, line: 'nope' })).toMatchObject({ ok: false, error: { code: 'forbidden' } });

    // 3. Per-scope negative test: a key with EVERY scope EXCEPT `s` is refused with `requiredScope: s`.
    const probeByScope: Record<ClientKeyScope, Record<string, unknown>> = {
      'machines:read': { type: 'machines' },
      'models:read': { type: 'models' },
      'sessions:create': { type: 'session.create', opId: 'neg-create' },
      'sessions:read': { type: 'sessions' },
      'sessions:control': { type: 'session.rename', sessionKey: sk, title: 'x' },
      'sessions:files': { type: 'session.files', sessionKey: sk },
      'blobs:put': { type: 'blob.put', base64: Buffer.from('a').toString('base64') },
      waits: { type: 'wait.list' },
      'tell:owner': { type: 'session.tell', target: 'owner', line: 'hello' },
    };
    for (const omitted of CLIENT_KEY_SCOPES) {
      const rest = CLIENT_KEY_SCOPES.filter((s) => s !== omitted);
      const id = `no-${omitted.replace(':', '-')}`;
      const k = (await h.clientsKey(id, 'issue', { scopes: rest })).key!;
      const ws = await connectWs(wsUrl, { token: k });
      const res = await ws.ask(probeByScope[omitted]);
      expect(res, `missing ${omitted}`).toMatchObject({
        ok: false,
        error: { code: 'forbidden', detail: { reason: 'missing_scope', requiredScope: omitted } },
      });
      expect((res.error as { message: string }).message).toContain(omitted);
      ws.close();
      await ws.closed;
    }
  });

  it('isolates sessions per creating client key and enforces agent, machine, cwdRoots, harness, model and permission mode bounds #CK-3', async () => {
    const allowedDir = tmp('aio-ck-allowed-');
    const outsideDir = tmp('aio-ck-outside-');
    writeFileSync(join(allowedDir, 'secret.txt'), 'alpha-file\n');
    const boxes = fakeRemoteBoxes(['box-a', 'box-b']);

    const raw = {
      harnesses: {
        cc: { use: 'claude-code', run: { model: 'sonnet' } },
        cx: { use: 'codex' },
      },
      agents: {
        dev: {
          harness: 'cc',
          cwd: allowedDir,
          sessionParams: {
            cwdRoots: [allowedDir],
            envKeys: [],
            machines: ['box-a'],
            models: ['instance:cc'],
          },
        },
        other: {
          harness: 'cx',
          cwd: allowedDir,
          sessionParams: {
            cwdRoots: [allowedDir],
            envKeys: [],
            machines: ['box-a', 'box-b'],
            models: '*',
          },
        },
        priv: {
          harness: 'cc',
          cwd: allowedDir,
          profile: 'bypass',
          sessionParams: {
            cwdRoots: [allowedDir],
            envKeys: [],
          },
        },
      },
      defaultAgent: 'dev',
    };
    const w = await daemon({
      raw,
      console: true,
      moduleRegistry: new ModuleRegistry([...builtinModules.modules, boxes.mod]),
    });
    const wsUrl = wsUrlOf(w.gw.console!.url);
    const h = await w.host();
    const localOwner = await w.client();

    // Owner creates its own session.
    const ownerCreated = (await localOwner.exchange({ type: 'session.create', opId: 'own-1', agent: 'dev', cwd: allowedDir })).value as { sessionKey: string };
    const ownerSk = ownerCreated.sessionKey;

    // Issue two client keys: alpha (bounded) and beta (unbounded except default permissionModes=['restricted']).
    const alphaKey = (
      await h.clientsKey('alpha', 'issue', {
        scopes: [...CLIENT_KEY_SCOPES],
        bounds: {
          agents: ['dev', 'priv'],
          machines: ['local', 'box-a'],
          cwdRoots: [allowedDir],
          harnesses: ['cc'],
          models: ['instance:cc'],
          permissionModes: ['restricted'],
        },
      })
    ).key!;
    const betaKey = (
      await h.clientsKey('beta', 'issue', {
        scopes: [...CLIENT_KEY_SCOPES],
      })
    ).key!;

    const alphaWs = await connectWs(wsUrl, { token: alphaKey });
    const betaWs = await connectWs(wsUrl, { token: betaKey });

    // Alpha creates its own session within bounds -> OK.
    const aCreate = await alphaWs.ask({ type: 'session.create', opId: 'a-1', agent: 'dev', cwd: allowedDir, input: { content: [{ type: 'text', text: 'hi' }] } });
    expect(aCreate).toMatchObject({ ok: true, value: { created: true } });
    const alphaSk = (aCreate.value as { sessionKey: string }).sessionKey;
    await until(() => w.gw.hub.log.read(alphaSk, 0).some((e) => e.body.t === 'turn.completed'));
    // Verify alpha's turn ran in restricted profile.
    const alphaTurn = w.gw.hub.log.read(alphaSk, 0).find((e) => e.body.t === 'turn.started');
    expect(alphaTurn?.body).toMatchObject({ run: { profile: 'restricted' } });

    // Beta creates its own session -> OK.
    const bCreate = await betaWs.ask({ type: 'session.create', opId: 'b-1', agent: 'dev', cwd: allowedDir });
    expect(bCreate).toMatchObject({ ok: true, value: { created: true } });
    const betaSk = (bCreate.value as { sessionKey: string }).sessionKey;

    // Cross-client & owner session isolation: alpha ONLY sees alphaSk in `sessions`, never betaSk or ownerSk.
    const alphaSessions = await alphaWs.ask({ type: 'sessions' });
    expect(alphaSessions).toMatchObject({ ok: true });
    expect((alphaSessions.value as Array<{ sessionKey: string }>).map((s) => s.sessionKey)).toEqual([alphaSk]);

    // Alpha CANNOT read, control, inspect files, subscribe, or wait on betaSk OR ownerSk.
    for (const foreignSk of [betaSk, ownerSk]) {
      for (const frame of [
        { type: 'session.info', sessionKey: foreignSk },
        { type: 'session.history', sessionKey: foreignSk },
        { type: 'session.read', target: { session: foreignSk } },
        { type: 'session.config', sessionKey: foreignSk },
        { type: 'requests.list', sessionKey: foreignSk },
        { type: 'command', command: { type: 'subscribe', sessionKey: foreignSk, tier: 'full' } },
        { type: 'command', command: { type: 'input', sessionKey: foreignSk, mode: 'queue', input: { content: [{ type: 'text', text: 'pwn' }] } } },
        { type: 'command', command: { type: 'interrupt', sessionKey: foreignSk } },
        { type: 'command', command: { type: 'control', sessionKey: foreignSk, op: 'reset' } },
        { type: 'session.config.set', opId: `f-cfg-${foreignSk}`, sessionKey: foreignSk, model: null },
        { type: 'session.archive', sessionKey: foreignSk },
        { type: 'session.close', sessionKey: foreignSk },
        { type: 'session.rename', sessionKey: foreignSk, title: 'hijack' },
        { type: 'session.files', sessionKey: foreignSk },
        { type: 'session.fs.read', sessionKey: foreignSk, path: 'secret.txt' },
        { type: 'session.git.status', sessionKey: foreignSk },
        { type: 'wait.add', child: { sessionKey: foreignSk } },
      ]) {
        const res = await alphaWs.ask(frame);
        expect(res, `${foreignSk} ${JSON.stringify(frame)}`).toMatchObject({ ok: false, error: { code: 'forbidden' } });
      }
    }

    // Parameter bounds outside allowed ranges on sessions:create:
    // 1. Agent outside bounds.agents ('other' not in ['dev', 'priv'])
    expect(await alphaWs.ask({ type: 'session.create', opId: 'bad-agent', agent: 'other', cwd: allowedDir })).toMatchObject({
      ok: false,
      error: { code: 'launch_not_allowed', detail: { fields: ['agent'] } },
    });
    // 2. Machine outside agent.sessionParams.machines / bounds.machines ('box-b')
    expect(await alphaWs.ask({ type: 'session.create', opId: 'bad-machine', agent: 'dev', machine: 'box-b' })).toMatchObject({
      ok: false,
      error: { code: 'launch_not_allowed', detail: { fields: ['machine'] } },
    });
    // 3. Working directory outside cwdRoots
    expect(await alphaWs.ask({ type: 'session.create', opId: 'bad-cwd', agent: 'dev', cwd: outsideDir })).toMatchObject({
      ok: false,
      error: { code: 'cwd_refused' },
    });
    // 4. Harness outside sessionParams.models / bounds.harnesses ('cx')
    expect(await alphaWs.ask({ type: 'session.create', opId: 'bad-harness', agent: 'dev', cwd: allowedDir, harness: 'cx' })).toMatchObject({
      ok: false,
      error: { code: 'launch_not_allowed', detail: { fields: ['harness'] } },
    });
    // 5. Model outside bounds.models / sessionParams.models ('id:anything')
    expect(await alphaWs.ask({ type: 'session.create', opId: 'bad-model', agent: 'dev', cwd: allowedDir, model: 'id:anything' })).toMatchObject({
      ok: false,
      error: { code: 'launch_not_allowed', detail: { fields: ['model'] } },
    });
    // 6. Permission mode outside bounds.permissionModes ('priv' agent has profile: 'bypass')
    expect(await alphaWs.ask({ type: 'session.create', opId: 'bad-perm', agent: 'priv', cwd: allowedDir })).toMatchObject({
      ok: false,
      error: { code: 'launch_not_allowed', detail: { fields: ['permissionMode'], permissionMode: 'bypass' } },
    });
    // Even beta (without explicit bounds) defaults to permissionModes: ['restricted'] and cannot launch bypass agent!
    expect(await betaWs.ask({ type: 'session.create', opId: 'beta-bad-perm', agent: 'priv', cwd: allowedDir })).toMatchObject({
      ok: false,
      error: { code: 'launch_not_allowed', detail: { fields: ['permissionMode'], permissionMode: 'bypass' } },
    });
    // A key explicitly granted permissionModes: ['restricted', 'bypass'] CAN launch 'priv'.
    const bypassKey = (
      await h.clientsKey('with-bypass', 'issue', {
        scopes: ['sessions:create'],
        bounds: { agents: ['priv'], permissionModes: ['restricted', 'bypass'] },
      })
    ).key!;
    const bypassWs = await connectWs(wsUrl, { token: bypassKey });
    expect(await bypassWs.ask({ type: 'session.create', opId: 'ok-perm', agent: 'priv', cwd: allowedDir })).toMatchObject({ ok: true });
  });

  it('a catalog model whose settings name looks like a profile (agy/neon) is not taken for the permission mode: the key gate checks the profile the session runs with #CK-3', async () => {
    const boxes = fakeRemoteBoxes(['box-a'], { catalog: [{ name: 'neon', harness: 'claude-code', profile: 'agy/neon' }] });
    const raw = {
      harnesses: { cc: { use: 'claude-code' } },
      agents: {
        dev: { harness: 'cc', profile: 'bypass', sessionParams: { cwdRoots: [tmp('aio-ck-neon-')], envKeys: [], machines: ['box-a'], models: '*' } },
      },
      defaultAgent: 'dev',
    };
    const w = await daemon({ raw, console: true, moduleRegistry: new ModuleRegistry([...builtinModules.modules, boxes.mod]) });
    const wsUrl = wsUrlOf(w.gw.console!.url);
    const h = await w.host();
    const issue = async (name: string, permissionModes: string[]) =>
      connectWs(wsUrl, { token: (await h.clientsKey(name, 'issue', { scopes: [...CLIENT_KEY_SCOPES], bounds: { agents: ['dev'], permissionModes } })).key! });

    // Allowed bypass: a session naming the catalog model is created, shows its settings name, and its turn runs bypass.
    const allowed = await issue('neon-ok', ['bypass', 'restricted']);
    const made = await allowed.ask({ type: 'session.create', opId: 'neon-1', agent: 'dev', machine: 'box-a', harness: 'cc', model: 'neon', input: { content: [{ type: 'text', text: 'hi' }] } });
    expect(made).toMatchObject({ ok: true, value: { created: true, placement: { machine: 'box-a', model: 'neon', modelSource: 'catalog', profile: 'agy/neon' } } });
    const sk = (made.value as { sessionKey: string }).sessionKey;
    await until(() => w.gw.hub.log.read(sk, 0).some((e) => e.body.t === 'turn.completed'));
    expect(w.gw.hub.log.read(sk, 0).find((e) => e.body.t === 'turn.started')?.body).toMatchObject({ run: { profile: 'bypass' } });
    // Setting the same name on a session later is checked the same way.
    const plain = await allowed.ask({ type: 'session.create', opId: 'neon-2', agent: 'dev', machine: 'box-a', harness: 'cc' });
    expect(plain).toMatchObject({ ok: true });
    const set = await allowed.ask({ type: 'session.config.set', opId: 'neon-set', sessionKey: (plain.value as { sessionKey: string }).sessionKey, model: 'neon' });
    expect(set).toMatchObject({ ok: true, value: { model: 'neon', modelSource: 'catalog', profile: 'agy/neon' } });

    // A key not allowed the agent's profile is still refused, and the refusal names that profile, not the settings name.
    const restricted = await issue('neon-no', ['restricted']);
    expect(await restricted.ask({ type: 'session.create', opId: 'neon-3', agent: 'dev', machine: 'box-a', harness: 'cc', model: 'neon' })).toMatchObject({
      ok: false,
      error: { code: 'launch_not_allowed', detail: { fields: ['permissionMode'], permissionMode: 'bypass' } },
    });
  });

  it('enforces attacker checklist: 403 on every admin HTTP route, refuses forbidden WS frames, bounds connections/frames/blobs per key and total, constant-time identical 401 on wrong/revoked/unknown keys, refuses URL query keys #CK-4', async () => {
    let clock = 100_000;
    const logs: string[] = [];
    const w = await daemon({
      console: true,
      gateway: {
        logger: (level, msg) => logs.push(`${level} ${msg}`),
        clientKeys: {
          maxConnectionsPerKey: 2,
          maxTotalConnections: 3,
          maxFramesPerSecondPerKey: 4,
          maxFramesPerSecondTotal: 6,
          maxBlobBytesPerKey: 100,
          maxBlobBytesTotal: 150,
          now: () => clock,
        },
      },
    });
    const baseUrl = w.gw.console!.url;
    const wsUrl = wsUrlOf(baseUrl);
    const h = await w.host();

    const kA = (await h.clientsKey('att-a', 'issue', { scopes: [...CLIENT_KEY_SCOPES] })).key!;
    const kB = (await h.clientsKey('att-b', 'issue', { scopes: [...CLIENT_KEY_SCOPES] })).key!;
    const kRevoked = (await h.clientsKey('att-rev', 'issue', { scopes: [...CLIENT_KEY_SCOPES] })).key!;
    await h.clientsKey('att-rev', 'revoke');

    // 1. Every admin HTTP route returns 403 for a valid scoped client key.
    const adminRoutes: Array<{ method: string; path: string; body?: unknown }> = [
      ...ADMIN_ENDPOINTS.map((e) => ({
        method: e.method,
        path: e.path.replace(':inputId', 'in_1').replace(':id', 'alpha'),
        ...(e.body ? { body: {} } : {}),
      })),
      { method: 'POST', path: '/api/login-link', body: {} },
      { method: 'POST', path: '/api/console-proof', body: { challenge: '0123456789abcdef' } },
      { method: 'GET', path: '/api/scopes' },
      { method: 'GET', path: '/api/scopes/agent:dev/channels' },
      { method: 'GET', path: '/api/nonexistent' },
    ];
    for (const r of adminRoutes) {
      const res = await fetch(`${baseUrl}${r.path}`, {
        method: r.method,
        headers: {
          Authorization: `Bearer ${kA}`,
          ...(r.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(r.body !== undefined ? { body: JSON.stringify(r.body) } : {}),
      });
      expect(res.status, `${r.method} ${r.path}`).toBe(403);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('forbidden');
    }

    // 2. Key in URL query is refused (400) on BOTH /ws and /api/* (even when valid Authorization header is also sent!).
    for (const query of [`?token=${kA}`, `?key=${kA}`, `?access_token=${kA}`, `?foo=${kA}`, `?${kA}`, `?foo=Bearer%20${kA}`]) {
      await expect(connectWs(`${wsUrl}${query}`)).rejects.toMatchObject({ status: 400 });
      await expect(connectWs(`${wsUrl}${query}`, { token: kA })).rejects.toMatchObject({ status: 400 });
      const httpRes = await fetch(`${baseUrl}/api/status${query}`, { headers: { Authorization: `Bearer ${kA}` } });
      expect(httpRes.status, `/api/status${query}`).toBe(400);
    }

    // 3. Wrong secret, revoked key, and unknown key get the EXACT same 401 answer on /ws and /api/status.
    const wrongSecret = `aioc_att-a_${'A'.repeat(43)}`;
    const unknownKey = `aioc_unknown_${'B'.repeat(43)}`;
    const httpAnswers: Array<{ status: number; body: string }> = [];
    const wsAnswers: Array<{ status: number; body: string }> = [];
    for (const bad of [wrongSecret, kRevoked, unknownKey]) {
      const hr = await fetch(`${baseUrl}/api/status`, { headers: { Authorization: `Bearer ${bad}` } });
      httpAnswers.push({ status: hr.status, body: await hr.text() });
      let wsErr: { status?: number; body?: string } = {};
      try {
        await connectWs(wsUrl, { token: bad });
      } catch (e) {
        wsErr = e as { status?: number; body?: string };
      }
      wsAnswers.push({ status: wsErr.status ?? 0, body: wsErr.body ?? '' });
    }
    expect(httpAnswers[0]).toEqual({ status: 401, body: JSON.stringify({ error: { code: 'unauthorized', message: 'wrong token' } }) });
    expect(httpAnswers[1]).toEqual(httpAnswers[0]);
    expect(httpAnswers[2]).toEqual(httpAnswers[0]);
    expect(wsAnswers[0]).toEqual({ status: 401, body: JSON.stringify({ error: { code: 'unauthorized', message: 'wrong token' } }) });
    expect(wsAnswers[1]).toEqual(wsAnswers[0]);
    expect(wsAnswers[2]).toEqual(wsAnswers[0]);

    // 4. Every forbidden frame on /ws is refused even when the key holds ALL 9 scopes.
    const wsA1 = await connectWs(wsUrl, { token: kA });
    const forbiddenFrames: Record<string, unknown>[] = [
      { type: 'command', command: { type: 'resolve', sessionKey: 's:x:1', requestId: 'req_1', decision: { kind: 'allow_once' } } },
      { type: 'command', command: { type: 'resolve', sessionKey: 's:x:1', requestId: 'req_1', passOn: true } },
      { type: 'session.adopt', ref: 'tab-1' },
      { type: 'tui.attach' },
      { type: 'rules.list' },
      { type: 'rules.add', rule: { label: 'x', on: ['request'], steps: [] } },
      { type: 'rules.remove', ruleId: 'r_1' },
      { type: 'rules.test', sample: { event: 'request' } },
      { type: 'appointments.list' },
      { type: 'appointments.add', appointment: { delegateSessionKey: 's:x:1', scope: { sessionKey: 's:x:2' }, ttlMs: 60_000 } },
      { type: 'appointments.remove', appointmentId: 'a_1' },
      { type: 'requests.appointed.list' },
      { type: 'requests.overturn', sessionKey: 's:x:1', requestId: 'r_1' },
      { type: 'host.hello', token: w.gw.token, name: 'evil' },
      { type: 'bindings.get' },
      { type: 'bindings.put', table: { version: '1', rules: [] } },
      { type: 'backends.list' },
      { type: 'backends.key', backend: 'x', op: 'issue' },
      { type: 'backends.forget', backend: 'x' },
      { type: 'clients.list' },
      { type: 'clients.key', client: 'evil', op: 'issue', scopes: [] },
      { type: 'tenant.list' },
      { type: 'tenant.apply', name: 'alice' },
      { type: 'tenant.stop', name: 'alice' },
      { type: 'tenant.remove', name: 'alice' },
      { type: 'blob.stat', ref: `sha256:${'0'.repeat(64)}` },
      { type: 'blob.get', ref: `sha256:${'0'.repeat(64)}` },
      { type: 'watch.list' },
      { type: 'topic.list' },
      { type: 'session.ask', target: 's:x:1', line: 'hi' },
      { type: 'listen.list' },
      { type: 'session.tell', target: 's:x:1', line: 'hi' },
      { type: 'session.prepare', sessionKey: 's:x:1', agent: 'dev', launch: {} },
      { type: 'session.hello', token: 'aios_h_x' },
      { type: 'module.connect', module: 'x', hello: {} },
      { type: 'caller.whoami' },
      { type: 'client.features' },
    ];
    // Advance clock before each batch so frame-rate limiter doesn't mask forbidden checks.
    for (const f of forbiddenFrames) {
      clock += 1001;
      const res = await wsA1.ask(f);
      expect(res, JSON.stringify(f)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    }

    // 5. Connection bounds: per-key (2) and total (3).
    const wsA2 = await connectWs(wsUrl, { token: kA });
    // 3rd connection for att-a refused 429 (per-key limit 2).
    await expect(connectWs(wsUrl, { token: kA })).rejects.toMatchObject({ status: 429 });
    // 1st connection for att-b succeeds (total = 3).
    const wsB1 = await connectWs(wsUrl, { token: kB });
    // 2nd connection for att-b refused 429 (total limit 3).
    await expect(connectWs(wsUrl, { token: kB })).rejects.toMatchObject({ status: 429 });
    // Closing wsA2 frees a slot so att-b can connect.
    wsA2.close();
    await wsA2.closed;
    await until(() => w.gw.clientKeyLimiter.totalConnections() === 2);
    const wsB2 = await connectWs(wsUrl, { token: kB });
    wsB2.close();
    await wsB2.closed;

    // 6. Frame-rate bounds: per-key (4/s) and total (6/s).
    clock += 2000;
    for (let i = 0; i < 4; i++) expect(await wsA1.ask({ type: 'machines' })).toMatchObject({ ok: true });
    expect(await wsA1.ask({ type: 'machines' })).toMatchObject({ ok: false, error: { code: 'rate_limited', retryable: true, detail: { scope: 'per_key' } } });
    // att-b gets 2 more frames (total = 6), then hits total frame rate limit.
    expect(await wsB1.ask({ type: 'machines' })).toMatchObject({ ok: true });
    expect(await wsB1.ask({ type: 'machines' })).toMatchObject({ ok: true });
    expect(await wsB1.ask({ type: 'machines' })).toMatchObject({ ok: false, error: { code: 'rate_limited', retryable: true, detail: { scope: 'total' } } });
    // Next second resets window.
    clock += 1001;
    expect(await wsA1.ask({ type: 'machines' })).toMatchObject({ ok: true });

    // 7. Blob byte bounds: per-key (100) and total (150).
    clock += 1001;
    expect(await wsA1.ask({ type: 'blob.put', base64: Buffer.alloc(60, 1).toString('base64') })).toMatchObject({ ok: true, value: { size: 60 } });
    expect(await wsA1.ask({ type: 'blob.put', base64: Buffer.alloc(50, 2).toString('base64') })).toMatchObject({ ok: false, error: { code: 'quota_exceeded' } });
    expect(await wsB1.ask({ type: 'blob.put', base64: Buffer.alloc(55, 3).toString('base64') })).toMatchObject({ ok: true, value: { size: 55 } });
    expect(await wsB1.ask({ type: 'blob.put', base64: Buffer.alloc(45, 4).toString('base64') })).toMatchObject({ ok: false, error: { code: 'quota_exceeded' } });

    // Secrets never logged anywhere (including query rejection logs).
    const allLogs = logs.join('\n');
    expect(allLogs).not.toContain(kA);
    expect(allLogs).not.toContain(kB);
    expect(allLogs).not.toContain(kRevoked);
  });

  it('strictly isolates scoped client keys per tenant on a multi-tenant host: nothing crosses a tenant #CK-3 #CK-4', async () => {
    const dir = tmp('aio-ck-tenants-');
    const configPath = join(dir, 'aio.config.json');
    const write = (p: string, v: unknown) => writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v, null, 2) + '\n', { mode: 0o600 });
    const harnessCfg = { main: { use: 'claude-code' } };
    write(configPath, {
      dataDir: dir,
      harnesses: harnessCfg,
      console: { port: 0 },
      tenants: { local: ['alice', 'bob'], console: { enabled: true, host: '127.0.0.1', port: 0 } },
    });
    write(join(dir, '.env.live'), '');
    for (const name of ['alice', 'bob']) {
      mkdirSync(join(dir, 'tenants', name), { recursive: true, mode: 0o700 });
      write(join(dir, 'tenants', name, 'aio.config.json'), {
        dataDir: '.',
        harnesses: harnessCfg,
        agents: { worker: { harness: 'main', sessionParams: { cwdRoots: [join(dir, 'tenants', name)], envKeys: [] } } },
        defaultAgent: 'worker',
      });
      write(join(dir, 'tenants', name, '.env.live'), '');
    }

    const tenants = new Tenants({
      configPath,
      print: () => undefined,
      start: (g: GatewayOptions) => Gateway.start({ ...g, harness: new FakeHarness() as HarnessAdapter }),
    });
    const config = loadConfig({ path: configPath, cwd: dir });
    await tenants.startListeners(config);
    const http = tenants.httpFor('', true);
    const gw = await Gateway.start({
      config,
      harness: new FakeHarness() as HarnessAdapter,
      console: true,
      claimAccounts: tenants.claimFor(''),
      tenantFrames: tenants,
      ...(http ? { http } : {}),
      logger: () => undefined,
    });
    cleanups.push(async () => {
      await Promise.all([tenants.stopAll(), gw.stop()]);
      await tenants.closeListeners();
    });
    await tenants.attach(gw);

    const connectAdmin = async (sock: string) => {
      const c = await LocalClient.connect(sock);
      await c.hello({ token: readTokenFile(tokenPath(sock)), name: 'admin' });
      cleanups.push(() => c.close());
      return c;
    };
    const aliceGw = tenants.gateway('alice')!;
    const bobGw = tenants.gateway('bob')!;
    const aliceAdmin = await connectAdmin(aliceGw.config.socketPath);
    const bobAdmin = await connectAdmin(bobGw.config.socketPath);

    const aliceKey = (await aliceAdmin.clientsKey('ci', 'issue', { scopes: ['sessions:create', 'sessions:read', 'sessions:control'] })).key!;
    const bobKey = (await bobAdmin.clientsKey('ci', 'issue', { scopes: ['sessions:create', 'sessions:read', 'sessions:control'] })).key!;

    const aliceBase = aliceGw.console!.url;
    const bobBase = bobGw.console!.url;
    const defaultBase = gw.console!.url;
    const aliceWsUrl = wsUrlOf(aliceBase, '/ws');
    const bobWsUrl = wsUrlOf(bobBase, '/ws');
    const defaultWsUrl = wsUrlOf(defaultBase, '/ws');

    // Alice's key works ONLY on /t/alice/ws; refused 401 on /t/bob/ws and default /ws, and 403 on /t/alice/api/status.
    const aliceWs = await connectWs(aliceWsUrl, { token: aliceKey });
    const bobWs = await connectWs(bobWsUrl, { token: bobKey });
    await expect(connectWs(bobWsUrl, { token: aliceKey })).rejects.toMatchObject({ status: 401 });
    await expect(connectWs(defaultWsUrl, { token: aliceKey })).rejects.toMatchObject({ status: 401 });
    await expect(connectWs(aliceWsUrl, { token: bobKey })).rejects.toMatchObject({ status: 401 });
    const aliceHttp = await fetch(`${aliceBase}/api/status`, { headers: { Authorization: `Bearer ${aliceKey}` } });
    expect(aliceHttp.status).toBe(403);

    // Sessions created in each tenant stay strictly isolated even with the same client key id ('ci').
    const sAlice = ((await aliceWs.ask({ type: 'session.create', opId: 't-a-1', agent: 'worker' })).value as { sessionKey: string }).sessionKey;
    const sBob = ((await bobWs.ask({ type: 'session.create', opId: 't-b-1', agent: 'worker' })).value as { sessionKey: string }).sessionKey;
    expect(await aliceWs.ask({ type: 'session.info', sessionKey: sAlice })).toMatchObject({ ok: true });
    expect(await aliceWs.ask({ type: 'session.info', sessionKey: sBob })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await bobWs.ask({ type: 'session.info', sessionKey: sAlice })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });

  it('hardens against audit attack vectors: remote ~/.. escape, pre-claiming reserved keys, owner-turn revocation, machines observed stripping, pre-query bounds, revoke/re-issue isolation, and sessions.past machine hiding #CK-3 #CK-4', async () => {
    const allowedDir = tmp('aio-ck-harden-ok-');
    const outsideDir = tmp('aio-ck-harden-out-');
    let queryCalls = 0;
    const fake = new FakeHarness();
    const remoteMod: ModuleManifest = {
      id: 'fake-remote-audit',
      kind: 'feature',
      setup: () => ({
        placement: {
          machines: () => [
            {
              name: 'box-a',
              machineId: 'm_secret_box_a_123456',
              self: false,
              hostname: 'box-a.internal',
              state: 'ready',
              kinds: ['claude-code', 'codex'],
              defaultCwd: '~/work',
              instances: [
                { target: 'cc', kind: 'claude-code' },
                { target: 'cx', kind: 'codex' },
              ],
              features: ['query'],
              wsUrl: 'wss://internal.example/exec',
              observed: [
                {
                  ref: 'tab-secret',
                  kind: 'claude-code',
                  cwd: '/private/owner/repo',
                  startedAt: 1,
                  where: {},
                  nativeId: 'nat_secret_1',
                  state: 'idle',
                  bound: false,
                },
              ],
            },
            {
              name: 'box-secret',
              machineId: 'm_secret_box_b_123456',
              self: false,
              hostname: 'box-secret.internal',
              state: 'ready',
              kinds: ['claude-code'],
              defaultCwd: '/srv',
              instances: [{ target: 'cc', kind: 'claude-code' }],
              features: ['query'],
              observed: [],
            },
          ],
          adapterFor: (m: string, target: string, x: { cwdOf(key: string): string | undefined }): HarnessAdapter => ({
            id: `@${m}/${target}`,
            probe: () => fake.probe(),
            open: (args) => fake.open(args),
            placeOf: (key: string): HarnessPlace => ({
              machine: m,
              machineId: `m_${m}`,
              target,
              kind: target === 'cx' ? 'codex' : 'claude-code',
              ...(x.cwdOf(key) !== undefined ? { cwd: x.cwdOf(key)! } : {}),
            }),
          }),
          query: async (_m: string, _op: string, body: Record<string, unknown>) => {
            queryCalls++;
            return { cwd: typeof body.cwd === 'string' ? body.cwd : '~/work' };
          },
        },
      }),
    };
    const raw = {
      cwd: outsideDir,
      harnesses: {
        cc: { use: 'claude-code', run: { model: 'sonnet' } },
        cx: { use: 'codex' },
      },
      agents: {
        dev: {
          harness: 'cc',
          cwd: allowedDir,
          sessionParams: { cwdRoots: [allowedDir], envKeys: [], machines: ['box-a'], models: '*' },
        },
        noAgentCwd: {
          harness: 'cc',
          sessionParams: { cwdRoots: [allowedDir], envKeys: [] },
        },
      },
      defaultAgent: 'dev',
    };
    const w = await daemon({
      raw,
      console: true,
      moduleRegistry: new ModuleRegistry([...builtinModules.modules, remoteMod]),
    });
    const wsUrl = wsUrlOf(w.gw.console!.url);
    const h = await w.host();
    const localOwner = await w.client();

    // 1. Remote ~/../../etc escape AND pre-query bounds enforcement (Findings 1 & 4).
    const remoteKey = (
      await h.clientsKey('rem', 'issue', {
        scopes: ['machines:read', 'sessions:create', 'sessions:read', 'sessions:control', 'waits'],
        bounds: { agents: ['dev', 'noAgentCwd'], machines: ['local', 'box-a'], cwdRoots: ['~', allowedDir], harnesses: ['cc'] },
      })
    ).key!;
    const remWs = await connectWs(wsUrl, { token: remoteKey });

    // machines:read strips observed/wsUrl/machineId AND filters to bounds.machines (box-secret hidden).
    const mRes = await remWs.ask({ type: 'machines' });
    expect(mRes).toMatchObject({ ok: true });
    const machinesList = (mRes.value as { machines: Array<Record<string, unknown>> }).machines;
    expect(machinesList.map((m) => m.name)).toEqual(['local', 'box-a']);
    for (const m of machinesList) {
      expect(m.observed).toBeUndefined();
      expect(m.wsUrl).toBeUndefined();
      expect(m.machineId).toBeUndefined();
    }

    // Remote ~/../../etc and disallowed harness 'cx' are refused BEFORE calling placement.query.
    queryCalls = 0;
    expect(await remWs.ask({ type: 'session.create', opId: 'esc-1', agent: 'dev', machine: 'box-a', cwd: '~/../../etc' })).toMatchObject({
      ok: false,
      error: { code: 'cwd_refused' },
    });
    expect(await remWs.ask({ type: 'session.create', opId: 'esc-2', agent: 'dev', machine: 'box-a', cwd: '/etc' })).toMatchObject({
      ok: false,
      error: { code: 'cwd_refused' },
    });
    expect(await remWs.ask({ type: 'session.create', opId: 'esc-3', agent: 'dev', machine: 'box-a', cwd: '~/work', harness: 'cx' })).toMatchObject({
      ok: false,
      error: { code: 'launch_not_allowed', detail: { fields: ['harness'] } },
    });
    expect(queryCalls).toBe(0);

    // Local omitted cwd when config.cwd is outside agent.sessionParams.cwdRoots is refused (Finding 4).
    expect(await remWs.ask({ type: 'session.create', opId: 'omit-cwd', agent: 'noAgentCwd' })).toMatchObject({
      ok: false,
      error: { code: 'cwd_refused' },
    });

    // 2. Pre-claiming reserved / cross-prefix sessionKey is refused (Finding 2).
    for (const badKey of ['local:main', 'observe:m_1/nat_1', 'host:admin', 's:other:123', 'lark-bot:me:oc_1']) {
      expect(await remWs.ask({ type: 'session.create', opId: `pre-${badKey}`, agent: 'dev', cwd: allowedDir, sessionKey: badKey })).toMatchObject({
        ok: false,
        error: { code: 'forbidden' },
      });
    }

    // 3. When the owner takes a turn in a session created by a client key, the client key loses access (Finding 2).
    const created = await remWs.ask({ type: 'session.create', opId: 'own-turn-1', agent: 'dev', cwd: allowedDir });
    expect(created).toMatchObject({ ok: true });
    const sk = (created.value as { sessionKey: string }).sessionKey;
    expect(await remWs.ask({ type: 'session.history', sessionKey: sk })).toMatchObject({ ok: true });
    // Owner sends an input turn into sk.
    await localOwner.exchange({ type: 'command', command: { type: 'input', sessionKey: sk, mode: 'queue', input: { content: [{ type: 'text', text: 'owner takes over' }] } } });
    await until(() => w.gw.hub.log.read(sk, 0).some((e) => e.body.t === 'turn.completed'));
    // Client key can no longer read, inspect history, subscribe, or control sk!
    expect(await remWs.ask({ type: 'session.history', sessionKey: sk })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await remWs.ask({ type: 'command', command: { type: 'subscribe', sessionKey: sk, tier: 'full' } })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await remWs.ask({ type: 'command', command: { type: 'input', sessionKey: sk, mode: 'queue', input: { content: [{ type: 'text', text: 'sneak' }] } } })).toMatchObject({ ok: false, error: { code: 'forbidden' } });

    // 4. Revoking a key and re-issuing the SAME id never inherits old sessions, waits, or opIds (Finding 5).
    const c2 = await remWs.ask({ type: 'session.create', opId: 'gen-op-1', agent: 'dev', cwd: allowedDir });
    const sk2 = (c2.value as { sessionKey: string }).sessionKey;
    expect(await remWs.ask({ type: 'wait.add', child: { sessionKey: sk2 } })).toMatchObject({ ok: true });
    await h.clientsKey('rem', 'revoke');
    await expect(remWs.closed).resolves.toBeDefined();
    const reissuedKey = (
      await h.clientsKey('rem', 'issue', {
        scopes: ['sessions:create', 'sessions:read', 'sessions:control', 'waits'],
      })
    ).key!;
    const reWs = await connectWs(wsUrl, { token: reissuedKey });
    expect(await reWs.ask({ type: 'sessions' })).toMatchObject({ ok: true, value: [] });
    expect(await reWs.ask({ type: 'session.info', sessionKey: sk2 })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await reWs.ask({ type: 'wait.list' })).toMatchObject({ ok: true, value: [] });

    // 5. sessions.past without machines:read hides enrolled remote machine names (Finding 6).
    const pastRes = await reWs.ask({ type: 'sessions.past' });
    expect(pastRes).toMatchObject({ ok: true });
    expect(JSON.stringify(pastRes.value)).not.toContain('box-secret');
    expect(JSON.stringify(pastRes.value)).not.toContain('box-a');
    const badMachinePast = await reWs.ask({ type: 'sessions.past', machine: 'nope' });
    expect(badMachinePast).toMatchObject({ ok: false, error: { code: 'machine_unknown' } });
    expect(JSON.stringify(badMachinePast)).not.toContain('box-secret');
    expect(JSON.stringify(badMachinePast)).not.toContain('box-a');
  });
});

// Synthetic placement and item store, real scoped WebSocket, remote proxy,
// lane and gateway. Only the enrolled in-memory executor link supplies events.
it.each([
  'refresh chain', 'refresh pane', 'refresh native', 'refresh caps', 'refresh duplicate', 'refresh late', 'refresh gap', 'middle bind',
  'chain', 'middle historic item', 'middle historic job', 'late binding', 'middle gap', 'middle owner', 'middle reuse', 'middle admission', 'middle process', 'middle reset', 'middle trim',
  'valid', 'owner', 'missing', 'mismatch', 'nested', 'intervening', 'other engine', 'injected', 'failed',
  'reissue', 'role', 'legacy', 'wrong cursor', 'generation', 'downgrade', 'event', 'no marker', 'foreign job',
  'other client', 'foreign', 'boundary', 'new input', 'steer during launch', 'reuse', 'process', 'missing history', 'trimmed',
  'owner session', 'independent', 'missing flavor', 'wrong target kind', 'wrong placement kind',
])('scoped AGY dispatcher access through a continuation (%s) #CK-3', async mode => {
  const native = '11111111-2222-3333-4444-555555555555';
  const task = native + '/task-99';
  const parser = new AgyTranscriptParser({ fileKey: 'abcdefgh' });
  const input = new PaneInput({ kind: 'agy', pane: () => undefined, step() {}, emit() {} });
  const tracker = new TaskReceipts();
  const log = new FakeLog();
  log.events = (k, from) => w.gw.hub.log.read(k, from);
  const { host, db } = newHost({ log });
  cleanups.push(() => db.close());
  const { machineId } = await enrolled(host);
  const link = new FakeLink(host, machineId);
  link.connect(hello());
  const machine = host.machine('box-a')!;
  const target = 'agy-cli';
  const placementKind = mode === 'wrong placement kind' ? 'codex' : 'acp';
  const instance: { target: string; kind: string; flavor?: string } = { target, kind: placementKind, flavor: mode === 'other engine' ? 'other' : 'agy' };
  let x = 0;
  let feed!: (value: unknown) => void;
  let resetJournal!: () => void;
  const box: ModuleManifest = {
    id: 'agy-box', kind: 'feature',
    setup: () => ({
      placement: {
        machines: () => [{ name: 'box-a', machineId, state: 'ready', self: false, kinds: [instance.kind], features: ['query', 'pane'],
          instances: [instance], defaultCwd: '~', observed: [] }],
        query: async (_, op) => op === 'session.item.full'
          ? { available: true, text: 'Final answer in full' }
          : { cwd: '~/work', target, kind: placementKind, pane: { state: 'ready', server: 'default' } },
        adapterFor: () => ({
          id: '@box-a/' + target, dispatch: 'durable',
          probe: () => new FakeHarness().probe(),
          placeOf: () => ({ machine: 'box-a', machineId, target, kind: placementKind, flavor: 'agy' }),
          open: async args => {
            if (mode === 'chain' || mode.startsWith('middle historic')) {
              for (let i = 0; i < 1050; i++) {
                const itemId = i === 0 && mode === 'middle historic item' ? 'ag:abcdefgh:s5:t0' : 'ag:olditems:s' + i + ':t0';
                // Force a fingerprint hit in the other namespace on the valid path.
                const jobId = i === 0 && mode === 'middle historic job' ? native + ':task-5'
                  : i === 0 && mode === 'chain' ? 'ag:abcdefgh:s5:t0' : 'old:task-' + i;
                w.gw.hub.append(args.sessionKey, { ts: 1, level: 'primary', audience: 'status', durability: 'durable', itemId,
                  body: { t: 'item.completed', item: { itemId, title: 'old', type: 'command', status: 'completed', execution: { jobId } } } });
              }
            }
            const { bid } = host.pin(args.sessionKey, '@box-a/' + target, machine);
            const esid = 'e_' + 'c'.repeat(26);
            host.setBinding(bid, { esid });
            const binding = { bid, esid, gen: args.generation };
            const session = new RemoteSession(host, bid, machine, args.sessionKey, args.generation,
              { db, events: log.events } as never, () => {}, false, undefined, true);
            session.setOpenBinding(esid);
            resetJournal = () => session.journalReset(w.gw.hub.log.head(args.sessionKey));
            function send(e: AgyEvent) {
              const task = tracker.observe(binding, ++x, e);
              const agyWake = paneWake({ kind: 'acp', launch: { flavor: 'agy' } }, e, { nativeId: native, fileKey: 'abcdefgh' });
              const features = mode === 'downgrade' ? [EXEC_HOST_FEATURES.taskReceipt] : Object.values(EXEC_HOST_FEATURES);
              const frame = evFrame({ k: 'ev', ...binding, x, e, cls: 'A', task, agyWake }, new Set(features));
              if (mode === 'middle process' && frame.e.body.t === 'item.started' && frame.e.turnId === 'o:abcdefgh:s5') frame.esid = 'e_' + 'd'.repeat(26);
              if (frame.task && mode === 'no marker') delete frame.agyWake;
              if (mode === 'foreign job' && frame.agyWake) frame.agyWake = { ...frame.agyWake, jobId: 'other:task-99' };
              if (frame.task && mode === 'wrong cursor') frame.task.launchX--;
              if (frame.task && mode === 'missing') delete frame.task;
              if (frame.e.body.t === 'turn.completed' && mode === 'failed' && !frame.e.turnId?.startsWith('o:')) frame.e.body.status = 'failed';
              if (frame.e.body.t === 'turn.started' && frame.agyWake) {
                if (mode === 'process') frame.esid = 'e_' + 'd'.repeat(26);
                if (mode === 'generation') frame.gen++;
                if (mode === 'owner' || (mode === 'middle owner' && frame.agyWake.noticeStep === 8)) frame.e.body.owner = 'client:alpha';
                if (mode === 'other client') frame.e.body.owner = 'client:beta';
                if (mode === 'foreign') frame.e.body.initiator = 'foreign';
                if (mode === 'mismatch') frame.agyWake.jobId += '1';
                if (mode === 'nested') frame.e.parentItemId = 'other';
              }
              const wire = JSON.parse(JSON.stringify(frame));
              expect(check(ExecEv, wire)).toBe(true);
              host.event(link, wire);
              if (frame.task && mode === 'event') send({ ts: 1, level: 'primary', audience: 'status', durability: 'durable',
                body: { t: 'notice', code: 'other', message: 'unrelated' } });
            }
            const refresh = mode.startsWith('refresh ') || mode === 'middle bind';
            function bind(updated: boolean) {
              const where = updated && mode !== 'refresh duplicate' ? 'herdr w1:p1 (work)' : 'herdr w1:p1';
              send({ ts: 1, level: 'primary', audience: 'status', durability: 'durable',
                body: { t: 'session.bound', nativeId: !updated && mode === 'refresh native' ? native.slice(0, -1) + '6' : native,
                  observe: { ...{ origin: 'pane' }, input: updated && mode === 'refresh caps' ? 'none' : 'pane', answers: 'none', interrupt: 'none',
                    fidelity: 'transcript', where, ...(refresh ? { note: 'messages are typed into ' + where, attachments: [] } : {}),
                    pane: { mux: 'herdr', ...(refresh ? { server: 'default' } : {}), id: updated && mode === 'refresh pane' ? 'w1:p2' : 'w1:p1' } } } });
            }
            let rebound = false;
            feed = value => {
              input.lineEvents(value, x, parser.line(value)).forEach(send);
              if (mode === 'middle bind' && parser.turnId === 'o:abcdefgh:s5' && !rebound) { rebound = true; bind(false); }
            };
            const start = session.startTurn.bind(session);
            session.startTurn = async (id, inputs, run) => {
              await start(id, inputs, run);
              bind(false);
              input.expectFirst(id, inputs.map(i => i.inputId));
              feed({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'start' });
              if (refresh && mode !== 'refresh late') bind(true);

              feed({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', ...(refresh ? { thinking: 'plan', input_tokens: 10 } : {}),
                tool_calls: [{ name: 'run_command', args: { command_line: 'echo test' } }] });
              if (mode === 'refresh late') bind(true);
              if (refresh) send({ ts: 1, level: 'debug', audience: 'internal', durability: 'durable',
                body: { t: 'session.ready', nativeId: native, model: 'test' } });
              feed({ step_index: 2, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: ' + task });
              if (mode === 'steer during launch') return;
              feed({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Interim answer' });
            };
            return session;
          },
        }),
      },
    }),
  };
  const w = await daemon({ console: true, moduleRegistry: new ModuleRegistry([...builtinModules.modules, box]), raw: {
    harnesses: { cc: { use: 'claude-code' } }, topicTitles: { enabled: false },
    agents: { dev: { harness: 'cc', sessionParams: { cwdRoots: ['work'], envKeys: [], machines: ['box-a'], models: '*', panes: true } } }, defaultAgent: 'dev',
  } });
  const admin = await w.host();
  async function connect(id: string) {
    const { key } = await admin.clientsKey(id, 'issue', { scopes: ['sessions:create', 'sessions:read', 'sessions:control'],
      bounds: { agents: ['dev'], machines: ['box-a'], cwdRoots: ['~'], harnesses: [target] } });
    return connectWs(wsUrlOf(w.gw.console!.url), { token: key! });
  }
  let client = await connect('alpha');
  const other = await connect('beta');
  const create = { type: 'session.create', opId: 'test', machine: 'box-a', agent: 'dev', harness: target,
    cwd: '~/work', pane: 'required', input: { content: [{ type: 'text', text: 'start' }] } } as const;
  const created = mode === 'owner session' ? await (await w.client()).exchange(create) : await client.ask(create);
  expect(created).toMatchObject({ ok: true, value: { hosting: 'pane', paneStart: { state: 'started' } } });
  const { sessionKey } = created.value as { sessionKey: string };
  const rows = () => w.gw.hub.log.read(sessionKey, 0);
  if (mode === 'steer during launch') {
    await until(() => rows().some(r => r.body.t === 'input.consumed'));
    w.gw.hub.append(sessionKey, { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable',
      body: { t: 'input.admitted', disposition: 'steer', inputId: 'extra' } });
    feed({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Interim answer' });
  }
  await until(() => rows().some(r => r.body.t === 'turn.completed'));
  const subscribe = { type: 'command', command: { type: 'subscribe', sessionKey, tier: 'full' } };
  const history = { type: 'session.history', sessionKey };
  const full = { type: 'session.item.full', sessionKey, itemId: 'ag:abcdefgh:s5:res', part: 'text' };
  const seen: string[] = [];
  client.ws.on('message', msg => seen.push(msg.toString()));
  const forbidden = { ok: false, error: { code: 'forbidden' } };
  expect(await client.ask(subscribe)).toMatchObject(mode === 'owner session' ? forbidden : { ok: true });
  // Vary the live inventory independently of the recorded placement.
  if (mode === 'missing flavor') delete instance.flavor;
  if (mode === 'wrong target kind') instance.kind = 'codex';
  if (mode === 'wrong placement kind') instance.kind = 'acp';
  // Append the role record alone. The interactive setter also dispatches an owner input.
  if (mode === 'role') w.gw.hub.append(sessionKey, { ts: Date.now(), level: 'detail', audience: 'status', durability: 'durable',
    body: { t: 'session.role', role: 'reviewer', by: 'me' } });
  if (mode === 'boundary') w.gw.hub.append(sessionKey, { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable',
    body: { t: 'notice', code: 'session_ended', message: 'gone' } });
  if (mode === 'new input') w.gw.hub.append(sessionKey, { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable',
    body: { t: 'input.admitted', disposition: 'queued', inputId: 'other' } });
  if (mode === 'refresh gap') {
    const log = w.gw.hub.log;
    const read = log.read.bind(log);
    log.read = (key, from, limit) => read(key, from, limit).map(r =>
      key === sessionKey && r.body.t === 'session.ready' ? { ...r, src: undefined } : r);
  }
  if (mode === 'late binding') {
    const log = w.gw.hub.log;
    const read = log.read.bind(log);
    log.read = (key, from, limit) => {
      const events = read(key, from, limit);
      if (key !== sessionKey || from !== 0) return events;
      const bound = events.findLast(r => r.body.t === 'session.bound');
      const launch = events.find(r => r.body.t === 'item.completed' && r.body.item.execution?.run === 'running');
      if (!bound || !launch) return events;
      const moved = events.filter(r => r !== bound);
      moved.splice(moved.indexOf(launch) + 1, 0, bound);
      return moved.map((r, i) => ({ ...r, seq: i + 1 }));
    };
  }
  if (mode === 'missing history' || mode === 'trimmed') {
    const log = w.gw.hub.log;
    const read = log.read.bind(log);
    if (mode === 'trimmed') log.floor = key => key === sessionKey ? 1 : 0;
    else log.read = (key, from, limit) => read(key, from, limit).filter(r => key !== sessionKey || r.seq !== 1);
  }
  const finish = (step_index: number, task: string) => feed({ step_index, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE',
    content: mode === 'legacy' ? `[Message] taskId=${task} message=Task id "${task}" finished.` :
      `The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.

<SYSTEM_MESSAGE>
[Message] timestamp=2026-12-14T20:14:50Z sender=${task} priority=MESSAGE_PRIORITY_HIGH content=Task id "${task}" finished with result:
Command exited with code 0.
</SYSTEM_MESSAGE>` });
  finish(4, task);
  const chain = mode === 'chain' || mode === 'refresh chain';
  if (chain || mode.startsWith('middle ')) {
    for (const step of [5, 9, 13]) {
      const job = mode === 'middle reuse' && step === 5 ? task : native + '/task-' + step;
      if (mode === 'middle gap' && step === 9) feed({ step_index: step, type: 'UNKNOWN' });
      feed({ step_index: step, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { command_line: 'echo test' } }] });
      feed({ step_index: step + 1, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: ' + job });
      feed({ step_index: step + 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Snapshot ' + step });
      await until(() => rows().filter(r => r.body.t === 'turn.completed').length === (step + 3) / 4);
      if (mode === 'middle admission' && step === 5) w.gw.hub.append(sessionKey, {
        ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable',
        body: { t: 'input.admitted', disposition: 'queued', inputId: 'extra' },
      });
      if (mode === 'middle reset' && step === 5) resetJournal();
      if (mode === 'middle trim' && step === 5) w.gw.hub.log.floor = key => key === sessionKey ? 1 : 0;
      finish(step + 3, job);
    }
    feed({ step_index: 17, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Final answer', truncated_fields: ['content'] });
    await until(() => rows().filter(r => r.body.t === 'turn.completed').length === 5);
    if (mode === 'refresh chain') {
      expect(rows().filter(r => r.src).slice(0, 13).map(r => [Number(r.src!.split(':').at(-1)), r.body.t])).toEqual([
        [1, 'session.bound'], [3, 'input.consumed'], [4, 'item.completed'], [5, 'session.bound'],
        [6, 'item.completed'], [7, 'item.started'], [8, 'session.ready'], [9, 'item.completed'],
        [10, 'text.snapshot'], [11, 'usage'], [12, 'turn.completed'], [13, 'item.completed'], [14, 'turn.started'],
      ]);
    }
    const starts = rows().map(r => r.body).filter(b => b.t === 'turn.started');
    expect(starts.map(b => b.owner)).toEqual(['client:alpha', 'client:alpha', ...Array(3).fill(chain ? 'client:alpha' : undefined)]);
    for (const b of starts.slice(1)) expect(b).toMatchObject({ initiator: 'harness', inputIds: [], replyRoute: null });
    expect(await other.ask(history)).toMatchObject(forbidden);
    if (chain) {
      expect(rows().filter(r => r.body.t === 'input.admitted')).toHaveLength(1);
      const receipts = rows().filter(r => r.turnId === undefined).map(r => r.body)
        .flatMap(b => b.t === 'item.completed' && b.item.execution?.run === 'completed' ? [b.item.execution.jobId] : []);
      expect(receipts).toEqual([99, 5, 9, 13].map(id => native + ':task-' + id));
      await until(() => seen.some(s => s.includes('Final answer')));
      const page = await client.ask(history);
      expect(page.ok).toBe(true);
      for (const part of ['Snapshot 5', 'Snapshot 9', 'Snapshot 13', 'Final answer']) {
        expect(JSON.stringify(page.value)).toContain(part);
        expect(seen.join('')).toContain(part);
      }
      feed({ step_index: 18, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'independent turn' });
      await until(() => rows().filter(r => r.body.t === 'turn.started').length === 6);
    }
    expect(await client.ask(history)).toMatchObject(forbidden);
    expect(seen.join('')).not.toContain(chain ? 'independent turn' : 'Final answer');
    return;
  }
  if (mode === 'reuse') feed({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'duplicate update' });
  if (mode === 'intervening') feed({ type: 'CHECKPOINT', step_index: 5 });
  if (mode === 'injected') feed({ type: 'USER_INPUT', step_index: 5, source: 'SYSTEM', content: 'independent' });
  if (mode === 'reissue') {
    await admin.clientsKey('alpha', 'revoke');
    client = await connect('alpha');
  }
  feed({ step_index: mode === 'injected' ? 6 : 5, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Final answer', truncated_fields: ['content'] });
  await until(() => rows().filter(r => r.body.t === 'turn.completed').length === 2);
  if (mode !== 'valid' && mode !== 'independent') {
    const starts = rows().filter(r => r.body.t === 'turn.started');
    expect(starts).toHaveLength(2);
    expect(starts[1]!.body).not.toHaveProperty('owner');
    for (const q of [subscribe, history, full]) expect(await client.ask(q)).toMatchObject(forbidden);
    expect(await other.ask(history)).toMatchObject(forbidden);
    expect(seen.join('')).not.toContain('Final answer');
    return;
  }
  expect(rows().filter(r => r.body.t === 'turn.started').map(r => r.body)).toMatchObject([
    { initiator: 'host', owner: 'client:alpha' },
    { initiator: 'harness', inputIds: [], replyRoute: null, owner: 'client:alpha' },
  ]);
  await until(() => seen.some(s => s.includes('Final answer')));
  const page = await client.ask(history);
  expect(page).toMatchObject({ ok: true });
  expect(JSON.stringify(page.value)).toContain('Final answer');
  expect(rows().find(r => r.itemId === full.itemId)).toMatchObject({ body: { t: 'text.snapshot', final: true } });
  expect(await client.ask(full)).toMatchObject({ ok: true, value: { available: true, text: 'Final answer in full' } });
  for (const q of [subscribe, history, full]) expect(await other.ask(q)).toMatchObject(forbidden);
  if (mode === 'independent') feed({ step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'private input' });
  else feed({ step_index: 6, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'private input' });
  await until(() => rows().filter(r => r.body.t === 'turn.started').length === 3);
  for (const q of [subscribe, history, full]) expect(await client.ask(q)).toMatchObject(forbidden);
  expect(seen.join('')).not.toContain('private input');
});
