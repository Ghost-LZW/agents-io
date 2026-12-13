import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { EXEC_SUBPROTOCOL, parseExecSrc, type HarnessEvent, type InputRecord, type SessionEvent } from '@agents-io/protocol';
import { join as execJoin } from '../../../packages/executor/src/join.js';
import { Hub, MemorySessionLog } from '../../../packages/session/src/index.js';
import { startExecutor } from '../../../packages/executor/test/helpers.js';
import { ExecutorListener } from '../src/listener.js';
import { RemoteHarness } from '../src/session.js';
import { newHost, tmp } from './helpers.js';

/*
 * The host's listener, enrollment and proxy against the real executor (`aio-exec`, in process)
 * over a loopback WebSocket, driving the bridge's fake harness program: invite, join, approve,
 * the token at the upgrade, an open built from the executor's config, one turn whose events reach
 * the log with their cursor, acked (docs/design/host-executor §4, §5, §6.3, §6.7).
 */

const root = join(import.meta.dirname, '..', '..', '..');
const loader = ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', '--import', join(root, 'scripts', 'source-loader.mjs')];
const fakeHarness = join(root, 'harness', 'jsonl-bridge', 'test', 'fixtures', 'fake_harness.mjs');
const KEY = 'chat:remote';

let cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

const input = (inputId: string, text: string): InputRecord => ({ inputId, origin: { kind: 'human', principal: null, evidence: 'none', via: 'test', adapter: 'test' }, content: [{ type: 'text', text }], replyRoute: null, channelContext: {} });

async function waitFor<T>(pred: () => T | undefined | false, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = pred();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** The answer to an upgrade: its HTTP status when refused, `open` when it went through. */
function dial(url: string, headers: Record<string, string>, protocols: string[] = [EXEC_SUBPROTOCOL]): Promise<number | 'open'> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, protocols, { headers, perMessageDeflate: false });
    ws.on('unexpected-response', (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.on('open', () => {
      resolve('open');
      ws.terminate();
    });
    ws.on('error', () => undefined);
  });
}

describe('remote harness over a real link (host-executor §4, §5, §6)', () => {
  it('enrolls a machine by invite, join and approve, refuses wrong tokens at the upgrade, and runs a turn there', async () => {
    const h = newHost();
    h.host.ackDelayMs = 10;
    const listener = new ExecutorListener(h.host, { host: '127.0.0.1', port: 0, pollMs: 200 });
    const a = await listener.listen();
    cleanup.push(() => listener.close());
    h.host.publicUrl = `http://127.0.0.1:${a.port}`;
    const wsUrl = `ws://127.0.0.1:${a.port}/executor`;

    // The executor's machine: the bridge's fake harness as `fake`, roots at its own work dir.
    const base = tmp();
    const stateDir = join(base, 'state');
    const work = join(base, 'work');
    mkdirSync(work);
    const record = join(base, 'record.jsonl');
    const configPath = join(base, 'config.json');
    writeFileSync(configPath, JSON.stringify({ hosts: {}, harnesses: { fake: { use: 'bridge', command: process.execPath, args: [...loader, fakeHarness], env: { RECORD: record, CAPS: JSON.stringify({ steer: 'native' }) } } }, cwdRoots: [work], defaultCwd: work }));
    const logs: string[] = [];
    const log = (level: string, msg: string) => void logs.push(`${level}: ${msg}`);

    const { link } = h.host.enroll.invite('box-a');
    const joining = execJoin(link, { stateDir, configPath, log, hostname: 'box-a.lan', pollTimeoutMs: 5_000, retryMs: { min: 20, max: 50 } });
    await waitFor(() => h.host.enroll.list()[0]?.state === 'pending');
    h.host.enroll.approve('box-a', 'owner');
    const joined = await joining;
    expect(joined).toMatchObject({ hostId: h.host.hostId, already: false });

    // Refused at the upgrade, before any frame: no token, a wrong one, no subprotocol.
    expect(await dial(wsUrl, {})).toBe(401);
    expect(await dial(wsUrl, { authorization: `Bearer aiom_${joined.machineId}_${'W'.repeat(43)}` })).toBe(401);
    expect(h.audits.filter((x) => x.what === 'token_refused')).toHaveLength(2);

    const exec = await startExecutor({ stateDir, configPath, log, timers: { backoffMinMs: 20, backoffMaxMs: 100, refusedMs: 200 } });
    cleanup.push(() => exec.stop());
    await waitFor(() => h.host.isLive(joined.machineId));
    expect(h.audits.some((x) => x.what === 'connected')).toBe(true);

    const harness = new RemoteHarness({ name: 'claude-a', launch: { machine: 'box-a', target: 'fake' }, kernel: { db: h.db, events: (k, from) => h.log.events(k, from ?? 0) }, log });
    expect((await harness.probe()).caps.steer).toBe('native');
    // A target the machine never reported: the fallback caps are a stand-in, said so (`assumed`), never told as the session's (CL-1).
    const unreported = new RemoteHarness({ name: 'claude-b', launch: { machine: 'box-a', target: 'never-reported' }, kernel: { db: h.db, events: (k, from) => h.log.events(k, from ?? 0) }, log });
    expect(await unreported.probe()).toMatchObject({ version: 'unknown', assumed: true });
    // What the lane would send: a host cwd and the host's MCP endpoint, neither of which may reach the machine.
    const session = await harness.open({ sessionKey: KEY, generation: 1, cwd: '/host/only', run: { harness: 'claude-a', model: 'm', profile: 'default' }, mcp: { url: 'http://127.0.0.1:1/mcp', token: 'host-secret' } });
    const rows: HarnessEvent[] = [];
    const consuming = (async () => {
      for await (const e of session.events) rows.push(h.log.append(KEY, e));
    })();
    await session.startTurn('t1', [input('in_1', 'hello')], { harness: 'claude-a', model: 'm', profile: 'default' });
    await waitFor(() => rows.find((e) => e.body.t === 'turn.completed'));

    const calls = (await import('node:fs')).readFileSync(record, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>);
    const opened = calls.find((c) => c.call === 'open')!;
    expect(opened).toMatchObject({ cwd: work, mcp: false, run: { harness: 'fake', model: 'm', profile: 'default' } });
    expect(JSON.stringify(opened)).not.toContain('host-secret');
    expect(calls.filter((c) => c.call === 'startTurn')).toHaveLength(1);

    // Every executor event's row carries its cursor, gapless; the native id names the machine.
    const xs = rows.filter((e) => e.src).map((e) => parseExecSrc(e.src!)!.x);
    expect(xs.length).toBeGreaterThan(2);
    expect(xs).toEqual(xs.map((_, i) => xs[0]! + i));
    expect(rows.map((e) => e.body.t)).toEqual(expect.arrayContaining(['turn.started', 'turn.completed']));
    expect(session.nativeId()?.startsWith(`${joined.machineId}/`)).toBe(true);

    // Acked up to the last committed row; the turn's row is done.
    await waitFor(() => (h.db.prepare('SELECT applied_x FROM module_executors_cursors').get() as { applied_x: number } | undefined)?.applied_x === xs.at(-1));
    expect(h.db.prepare('SELECT op, state FROM module_executors_outbox ORDER BY n').all()).toEqual([
      { op: 'open', state: 'done' },
      { op: 'startTurn', state: 'done' },
    ]);
    // Feature `respond.driven` (HX-11): a decision for a request the driven harness no longer holds is refused `unknown_request` (nothing sent to it).
    expect(h.host.execInfo(joined.machineId)?.features).toContain('respond.driven');
    // When its hello came (a new run or a reconnect is another; the host's providers are kept per run).
    expect(h.host.execInfo(joined.machineId)?.helloAt).toEqual(expect.any(Number));
    const esid = (h.db.prepare('SELECT esid FROM module_executors_sessions WHERE esid IS NOT NULL').get() as { esid: string } | undefined)?.esid;
    expect(esid).toMatch(/^e_[a-z0-9]+$/);
    await session.respond('req_1', { kind: 'deny' });
    const answered = await waitFor(() => h.db.prepare("SELECT cid, state, body_json, result_json FROM module_executors_outbox WHERE op = 'respond' AND state IN ('done', 'failed')").get() as { cid: string; state: string; body_json: string; result_json: string } | undefined);
    expect(answered).toMatchObject({ cid: `r:${esid}:req_1`, state: 'failed' });
    expect(JSON.parse(answered.result_json)).toMatchObject({ error: { code: 'unknown_request' } });
    expect(JSON.parse(answered.body_json)).toMatchObject({ requestId: 'req_1' });
    expect(JSON.parse(answered.body_json)).not.toHaveProperty('decision');

    // The same bridge, executor and real host link carry both direct and queued steering.
    expect(h.host.execInfo(joined.machineId)?.features).toContain('steer.driven');
    await session.startTurn('t2', [input('in_2', 'long')]);
    await waitFor(() => rows.find(e => e.turnId === 't2' && e.body.t === 'turn.started'));
    expect(await session.steer([input('in_stale', 'old')], 'missing')).toBe('no_active_turn');
    expect(await session.steer([input('in_3', 'follow-up')], 't2')).toBe('steered');
    expect(await session.steerQueued!([input('in_4', 'was queued')], 't2')).toBe('steered');
    await waitFor(() => rows.find(e => e.body.t === 'input.consumed' && e.body.inputIds.includes('in_4')));
    const last = h.db.prepare("SELECT cid FROM module_executors_outbox WHERE op = 'steer' ORDER BY n DESC LIMIT 1").get() as { cid: string };
    h.db.prepare("UPDATE module_executors_outbox SET state = 'queued' WHERE cid = ?").run(last.cid);
    const replayed = h.host.result(last.cid, 2_000);
    h.host.pump();
    expect(await replayed).toMatchObject({ ok: true, replayed: true });
    const sent = (await import('node:fs')).readFileSync(record, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(r => r.call === 'steer');
    expect(sent.map(r => r.inputIds)).toEqual([['in_3'], ['in_4']]);
    await session.interrupt('t2');
    await waitFor(() => rows.find(e => e.turnId === 't2' && e.body.t === 'turn.completed'));
    await session.close('test');
    await consuming;
  }, 30_000);

  it("a session on the executor's machine passes its live steps to the host's subscribers: a subagent's item.progress, a flood coalesced (latest wins), none after its item ended (§5.4 eph)", async () => {
    const h = newHost();
    h.host.ackDelayMs = 10;
    const listener = new ExecutorListener(h.host, { host: '127.0.0.1', port: 0, pollMs: 200 });
    const a = await listener.listen();
    cleanup.push(() => listener.close());
    h.host.publicUrl = `http://127.0.0.1:${a.port}`;
    const base = tmp();
    const stateDir = join(base, 'state');
    const work = join(base, 'work');
    mkdirSync(work);
    const configPath = join(base, 'config.json');
    writeFileSync(configPath, JSON.stringify({ hosts: {}, harnesses: { fake: { use: 'bridge', command: process.execPath, args: [...loader, fakeHarness] } }, cwdRoots: [work], defaultCwd: work }));
    const log = () => undefined;
    const { link } = h.host.enroll.invite('box-a');
    const joining = execJoin(link, { stateDir, configPath, log, hostname: 'box-a.lan', pollTimeoutMs: 5_000, retryMs: { min: 20, max: 50 } });
    await waitFor(() => h.host.enroll.list()[0]?.state === 'pending');
    h.host.enroll.approve('box-a', 'owner');
    const joined = await joining;
    const exec = await startExecutor({ stateDir, configPath, log, timers: { backoffMinMs: 20, backoffMaxMs: 100, refusedMs: 200 } });
    cleanup.push(() => exec.stop());
    await waitFor(() => h.host.isLive(joined.machineId));

    // The host's session layer as its lane uses it: what the session yields is appended through the hub; a client subscribes.
    const sessionLog = new MemorySessionLog();
    const hub = new Hub(sessionLog);
    const seen: SessionEvent[] = [];
    const sub = hub.subscribe({ sessionKey: KEY, fromSeq: 0, tier: 'full' });
    const subscribed = (async () => {
      for await (const e of sub) seen.push(e);
    })();
    const harness = new RemoteHarness({ name: 'claude-a', launch: { machine: 'box-a', target: 'fake' }, kernel: { db: h.db, events: (k, from) => sessionLog.read(k, from ?? 0) }, log });
    const session = await harness.open({ sessionKey: KEY, generation: 1, cwd: '/host/only', run: { harness: 'claude-a', model: 'm', profile: 'default' } });
    const consuming = (async () => {
      for await (const e of session.events) hub.append(KEY, e);
    })();
    await session.startTurn('t1', [input('in_1', 'progress 300')], { harness: 'claude-a', model: 'm', profile: 'default' });
    await waitFor(() => seen.find((e) => e.body.t === 'turn.completed'));

    const progress = seen.filter((e) => e.body.t === 'item.progress');
    // Passing, as the host's own harnesses' are: never in the log, no cursor; the subagent's latest step of each burst came through.
    expect(progress.length).toBeGreaterThanOrEqual(2);
    for (const e of progress) expect(e).toMatchObject({ durability: 'ephemeral', turnId: 't1', body: { itemId: 'sub-1' } });
    for (const e of progress) expect(e.src).toBeUndefined();
    expect(sessionLog.read(KEY, 0).some((e) => e.body.t === 'item.progress')).toBe(false);
    const texts = progress.map((e) => (e.body as { text?: string }).text);
    expect(texts).toContain('step 300');
    expect(texts.at(-1)).toBe('step 301');
    // A flood of 301 is coalesced to a few frames (latest wins), not passed one by one.
    expect(progress.length).toBeLessThanOrEqual(6);
    // Nothing of the item passes after its durable end; the durable events stay gapless and in order.
    const ended = seen.findIndex((e) => e.body.t === 'item.completed');
    expect(ended).toBeGreaterThan(seen.lastIndexOf(progress.at(-1)!));
    expect(seen.findIndex((e) => e.body.t === 'item.started')).toBeLessThan(seen.indexOf(progress[0]!));
    const xs = sessionLog.read(KEY, 0).filter((e) => e.src).map((e) => parseExecSrc(e.src!)!.x);
    expect(xs).toEqual(xs.map((_, i) => xs[0]! + i));
    await session.close('test');
    await consuming;
    sub.close();
    await subscribed;
  }, 30_000);
});
