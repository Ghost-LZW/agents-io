import { createServer, type Server } from 'node:net';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { check, EXEC_FEATURES, EXEC_SUBPROTOCOL, EXEC_VERSION, ExecHello, MachinesAnswer, type ExecObserved, type KernelContext, type KernelOutcome, type ModuleCliArgs, type PlacementMachine } from '@agents-io/protocol';
import type { ExecPaneTab } from '@agents-io/protocol';
import { ExecutorHost, UNTRUSTED_OBSERVE_WARNING, type LinkHandle } from '../src/host.js';
import { AUTO_ADOPT_MAX_CONCURRENT, reconcileAutoAdopt } from '../src/observe.js';
import { ask, executorsInstance, executorsModule, listMachines, panesClean, placementMachines } from '../src/feature.js';
import { adoptedSessionKey } from '../src/ids.js';
import { enrolled, FakeLink, FakeLog, hello, joinReq, newHost, tmp } from './helpers.js';

/*
 * The feature module `executors` (docs/design/host-executor §4.1): off unless configured; its
 * listener's join endpoint, and the owner's commands as `aio executor` sends them over the
 * daemon's socket (`module.connect`).
 */

let cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

/** The parts of a kernel context the module uses. */
function kernel() {
  const db = new DatabaseSync(':memory:');
  const log = new FakeLog();
  const audit: string[] = [];
  const k = {
    id: 'executors',
    log: () => {},
    db,
    events: (key: string, from?: number) => log.events(key, from ?? 0),
    appendNative: (logKey: string, e: { name: string }) => void audit.push(`${logKey} ${e.name}`),
    stopping: () => false,
  } as unknown as KernelContext;
  return { k, audit };
}

const ok = (o: KernelOutcome) => {
  if (!o.ok) throw new Error(`${o.code}: ${o.message}`);
  return o.value as Record<string, unknown>;
};

describe('feature module executors (host-executor §4.1)', () => {
  it('is off unless its section is in the config; resolves the listener and publicUrl', () => {
    expect(executorsModule.config!.defaultEnabled).toBe(false);
    expect(executorsModule.config!.resolve({}, {} as never)).toEqual({ listen: { host: '0.0.0.0', port: 7443 } });
    expect(executorsModule.config!.resolve({ listen: { port: 9000 }, publicUrl: 'http://h.example:9000/' }, {} as never)).toEqual({ listen: { host: '0.0.0.0', port: 9000 }, publicUrl: 'http://h.example:9000' });
    expect(Object.keys(executorsModule.cli!)).toEqual(['executor', 'skills', 'panes', 'observe']);
    expect(executorsModule.admin!.routes!.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /api/executors', 'GET /api/executors/skills', 'POST /api/executors/skills', 'POST /api/executors/:machine/approve', 'POST /api/executors/:machine/reject', 'POST /api/executors/:machine/revoke', 'POST /api/executors/update', 'POST /api/executors/:machine/update']);
  });

  it('resolves executors.listen.tls paths, enforces https:// publicUrl with tls, and surfaces wss:// from one source', () => {
    const ctx = {
      where: 'executors',
      path: (p: string) => (p.startsWith('/') ? p : `/cfg/${p}`),
      fail: (msg: string) => {
        throw new Error(msg);
      },
    } as never;
    expect(
      executorsModule.config!.resolve(
        { listen: { port: 7443, tls: { cert: 'tls/server.pem', key: 'tls/server.key' } } },
        ctx,
      ),
    ).toEqual({
      listen: { host: '0.0.0.0', port: 7443, tls: { cert: '/cfg/tls/server.pem', key: '/cfg/tls/server.key' } },
    });
    expect(
      executorsModule.config!.resolve(
        {
          listen: { port: 7443, tls: { cert: '/etc/aio/cert.pem', key: '/etc/aio/key.pem' } },
          publicUrl: 'https://host.example:7443/',
        },
        ctx,
      ),
    ).toEqual({
      listen: { host: '0.0.0.0', port: 7443, tls: { cert: '/etc/aio/cert.pem', key: '/etc/aio/key.pem' } },
      publicUrl: 'https://host.example:7443',
    });
    expect(() =>
      executorsModule.config!.resolve(
        {
          listen: { port: 7443, tls: { cert: '/etc/aio/cert.pem', key: '/etc/aio/key.pem' } },
          publicUrl: 'http://host.example:7443',
        },
        ctx,
      ),
    ).toThrow(/executors\.publicUrl: must use https:\/\/ when executors\.listen\.tls is configured/);
    // Reverse proxy terminating TLS (no listen.tls) still allows https:// publicUrl.
    expect(executorsModule.config!.resolve({ publicUrl: 'https://proxy.example/aio/' }, ctx)).toEqual({
      listen: { host: '0.0.0.0', port: 7443 },
      publicUrl: 'https://proxy.example/aio',
    });
  });

  it('aio executor list prints wss:// when machines carry wsUrl', async () => {
    const path = join(tmp(), 'aio.sock');
    const server: Server = createServer((s) => {
      s.on('data', () =>
        void s.write(
          `${JSON.stringify({
            v: 1,
            type: 'result',
            id: 'executor',
            ok: true,
            value: [{ name: 'box-a', machineId: 'm_a', state: 'approved', live: true, hostname: 'box-a.lan', wsUrl: 'wss://host.example:7443/executor' }],
          })}\n`,
        ),
      );
    });
    await new Promise<void>((r) => server.listen(path, () => r()));
    cleanup.push(() => new Promise((r) => server.close(r)));
    let out = '';
    const w = vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((out += String(s)), true));
    cleanup.push(() => w.mockRestore());
    const a: ModuleCliArgs = { options: {}, positionals: ['list'], env: {}, socket: () => path };
    expect(await executorsModule.cli!.executor!.run(a)).toBe(0);
    w.mockRestore();
    expect(out).toContain('box-a\tconnected\tbox-a.lan\twss://host.example:7443/executor');
  });

  it('aio executor list (and its --json, the machines frame) shows what each executor keeps for its agents: the aio skill per target (refusals with why) and aio, as its last hello said', async () => {
    const { host } = newHost();
    const { machineId } = await enrolled(host, 'box-tools', 't'.repeat(22));
    const link = new FakeLink(host, machineId);
    host.register(link);
    const agentTools = {
      at: 1_765_000_000_000,
      skill: {
        targets: [
          { path: '/home/u/.agents/skills/aio/SKILL.md', state: 'unchanged' },
          { path: '/home/u/.claude/skills/aio/SKILL.md', state: 'updated' },
          { path: '/srv/shared/skills/aio/SKILL.md', state: 'unsafe', note: 'unsafe dir (mode 777)' },
        ],
      },
      aio: { action: 'created', form: 'launcher', path: '/home/u/.local/bin/aio', message: 'no aio found on PATH; created /home/u/.local/bin/aio' },
    };
    const h = hello({ agentTools });
    expect(check(ExecHello, h)).toBe(true);
    expect(host.sync(link, h)?.t).toBe('resume');
    expect(listMachines(host).find((m) => m.name === 'box-tools')?.agentTools).toEqual(agentTools);
    // The `machines` frame (`aio executor list --json`, `aio machines`, xm) carries it too.
    const machines = placementMachines(host);
    expect(machines.find((m) => m.name === 'box-tools')?.agentTools).toEqual(agentTools);
    expect(check(MachinesAnswer, { machines })).toBe(true);
    // An older executor says nothing of it: nothing is shown.
    expect(check(ExecHello, hello())).toBe(true);

    const path = join(tmp(), 'aio.sock');
    const server: Server = createServer((s) => {
      s.on('data', () =>
        void s.write(`${JSON.stringify({ v: 1, type: 'result', id: 'executor', ok: true, value: [{ name: 'box-tools', machineId, state: 'approved', live: true, agentTools }, { name: 'box-old', machineId: 'm_old', state: 'approved', live: true }] })}\n`),
      );
    });
    await new Promise<void>((r) => server.listen(path, () => r()));
    cleanup.push(() => new Promise((r) => server.close(r)));
    let out = '';
    const w = vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((out += String(s)), true));
    cleanup.push(() => w.mockRestore());
    const a: ModuleCliArgs = { options: {}, positionals: ['list'], env: {}, socket: () => path };
    expect(await executorsModule.cli!.executor!.run(a)).toBe(0);
    w.mockRestore();
    expect(out).toContain('box-tools\tconnected\taio skill: 2 in place, 1 refused (/srv/shared/skills/aio/SKILL.md: unsafe, unsafe dir (mode 777)); aio: created (launcher)\n');
    expect(out).toContain('box-old\tconnected\n');
  });

  it('aio executor list prints actionable fix hints for pane no_workspace and not_running states', async () => {
    const path = join(tmp(), 'aio.sock');
    const server: Server = createServer((s) => {
      s.on('data', () =>
        void s.write(
          `${JSON.stringify({
            v: 1,
            type: 'result',
            id: 'executor',
            ok: true,
            value: [
              {
                name: 'box-no-ws',
                machineId: 'm_nows',
                state: 'approved',
                live: true,
                hostname: 'box-no-ws.lan',
                pane: { tool: 'herdr', state: 'no_workspace', default: 'headless', detail: 'no workspace on server' },
              },
              {
                name: 'box-stopped',
                machineId: 'm_stop',
                state: 'approved',
                live: true,
                hostname: 'box-stopped.lan',
                pane: { tool: 'herdr', state: 'not_running', default: 'headless', detail: 'herdr server is not running' },
              },
            ],
          })}\n`,
        ),
      );
    });
    await new Promise<void>((r) => server.listen(path, () => r()));
    cleanup.push(() => new Promise((r) => server.close(r)));
    let out = '';
    const w = vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((out += String(s)), true));
    cleanup.push(() => w.mockRestore());
    const a: ModuleCliArgs = { options: {}, positionals: ['list'], env: {}, socket: () => path };
    expect(await executorsModule.cli!.executor!.run(a)).toBe(0);
    w.mockRestore();
    expect(out).toContain('pane: herdr no workspace (default headless; fix: herdr workspace create)');
    expect(out).toContain('pane: herdr not running (default headless; fix: herdr)');
  });

  it('invite, join over HTTP, approve and list through the commands aio executor sends', async () => {
    const { k, audit } = kernel();
    const inst = executorsInstance(k, { listen: { host: '127.0.0.1', port: 0 } }, { pollMs: 50 });
    expect(inst.connect({ op: 'list' })).toMatchObject({ ok: false, code: 'unavailable' });
    await inst.start();
    cleanup.push(() => inst.stop());
    const status = inst.status() as { url: string; hostId: string };
    const url = `http://127.0.0.1:${new URL(status.url).port}`;

    const inv = ok(inst.connect({ op: 'invite', name: 'box-a' }));
    const link = String(inv.link).replace(/^http:\/\/[^/]+/, url);
    const post = (body: unknown) => fetch(link, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const pending = await post(joinReq());
    expect(pending.status).toBe(202);
    expect(await pending.json()).toMatchObject({ state: 'pending', hostId: status.hostId });
    expect((await post({ nope: 1 })).status).toBe(400);
    expect((await fetch(`${url}/executor/join/aioi_${'z'.repeat(26)}`, { method: 'POST', body: JSON.stringify(joinReq()) })).status).toBe(404);
    expect(ok(inst.connect({ op: 'list' }))).toMatchObject([{ name: 'box-a', state: 'pending', hostname: 'box-a.lan', address: '127.0.0.1', live: false }]);
    expect(inst.connect({ op: 'approve', name: 'nobody' })).toMatchObject({ ok: false, code: 'unknown_machine' });
    ok(inst.connect({ op: 'approve', name: 'box-a' }));
    const granted = await post(joinReq());
    expect(granted.status).toBe(200);
    expect(await granted.json()).toMatchObject({ wsUrl: expect.stringMatching(/^ws:\/\/.+\/executor$/), token: expect.stringMatching(/^aiom_m_/) });
    expect(audit).toEqual(expect.arrayContaining([expect.stringMatching(/^executors:m_\w+ executors\.invited$/), expect.stringMatching(/executors\.joined$/), expect.stringMatching(/executors\.approved$/)]));
  });

  it('a waiting join sends the owner an approve card; an owner tap approves it, other taps and old cards do not; the console has the same buttons #HX-10', async () => {
    const { k } = kernel();
    const owner = { channel: 'lark', account: 'default', conversationId: 'oc_owner' };
    const sent: { route: unknown; msg: { text: string; actions?: { id: string; label: string }[] }; a: { operationId: string; sessionKey: string } }[] = [];
    const edits: { text: string }[] = [];
    Object.assign(k as object, {
      owner: () => ({ principals: ['lark:owner'], sessionKey: 'owner-session' }),
      ownerRoute: () => owner,
      send: async (route: unknown, msg: never, a: never) => {
        sent.push({ route, msg, a });
        return { status: 'delivered', providerMessageId: `om_${sent.length}` };
      },
      channelFor: () => ({ edit: async (_r: unknown, _id: string, msg: { text: string }) => void edits.push(msg) }),
    });
    const inst = executorsInstance(k, { listen: { host: '127.0.0.1', port: 0 } }, { pollMs: 0 });
    await inst.start();
    cleanup.push(() => inst.stop());
    const url = `http://127.0.0.1:${new URL((inst.status() as { url: string }).url).port}`;
    const join = async (name: string, nonce: string) => {
      const inv = ok(inst.connect({ op: 'invite', name }));
      const link = String(inv.link).replace(/^http:\/\/[^/]+/, url);
      return { link, res: await fetch(link, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(joinReq(nonce)) }) };
    };
    const click = (actionId: string, principal: string) => inst.hooks.onAction.handle({ actionId, origin: { kind: 'human', principal: { id: principal, labels: [] }, evidence: 'platform_signed', via: 'lark', adapter: 'lark' } });

    expect((await join('box-a', 'a'.repeat(22))).res.status).toBe(202);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ route: owner, a: { operationId: expect.stringMatching(/^executors:pending:m_\w+:\d+$/), sessionKey: 'owner-session' } });
    expect(sent[0]!.msg.text).toBe('A machine wants to join as box-a: box-a.lan, 127.0.0.1. Approve it to let this host run agents there.');
    const [approve, reject] = sent[0]!.msg.actions!;
    expect([approve!.label, reject!.label]).toEqual(['Approve', 'Reject']);
    expect(await click('executors:nothing', 'lark:owner')).toBeUndefined();
    expect(await click(approve!.id, 'lark:stranger')).toEqual({ ok: false, reason: 'not_owner' });
    expect(await click(approve!.id, 'lark:owner')).toEqual({ ok: true });
    expect(ok(inst.connect({ op: 'list' }))).toMatchObject([{ name: 'box-a', state: 'approved' }]);
    await vi.waitFor(() => expect(edits).toHaveLength(1));
    expect(edits[0]!.text).toMatch(/Approved by lark:owner \(card\)\.$/);
    // The same card again: nothing waits for it any more.
    expect(await click(reject!.id, 'lark:owner')).toEqual({ ok: false, reason: 'already_answered' });

    // The console: the machines, and approve / reject / revoke by name.
    const routes = executorsModule.admin!.routes!;
    const route = (m: string, p: string) => routes.find((r) => r.method === m && r.path === p)!;
    const ctx = { console: {}, dir: tmp(), log: () => {}, env: {}, kernel: k };
    expect((await route('GET', '/api/executors').handle({ params: {}, body: undefined }, ctx)).body).toMatchObject([{ name: 'box-a', state: 'approved' }]);
    await join('box-b', 'b'.repeat(22));
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(await route('POST', '/api/executors/:machine/reject').handle({ params: { machine: 'box-b' }, body: undefined }, ctx)).toMatchObject({ status: 200 });
    await vi.waitFor(() => expect(edits).toHaveLength(2));
    expect(edits[1]!.text).toMatch(/Rejected by owner \(console\)/);
    expect(await route('POST', '/api/executors/:machine/approve').handle({ params: { machine: 'nobody' }, body: undefined }, ctx)).toMatchObject({ status: 404, body: { error: { code: 'unknown_machine' } } });
    expect(await route('POST', '/api/executors/:machine/revoke').handle({ params: { machine: 'box-a' }, body: undefined }, ctx)).toMatchObject({ status: 200 });
    expect(ok(inst.connect({ op: 'list' }))).toMatchObject([{ name: 'box-a', state: 'revoked' }, { name: 'box-b' }]);
    // Not running: the console says so.
    expect(await route('GET', '/api/executors').handle({ params: {}, body: undefined }, { ...ctx, kernel: kernel().k })).toMatchObject({ status: 503 });
  });

  it('aio executor asks the daemon over its socket and reads the answer', async () => {
    const path = join(tmp(), 'aio.sock');
    const frames: unknown[] = [];
    const server: Server = createServer((s) => {
      s.on('data', (d) => {
        frames.push(JSON.parse(d.toString().trim()));
        s.write(`${JSON.stringify({ v: 1, type: 'result', id: 'executor', ok: true, value: [{ name: 'box-a' }] })}\n`);
      });
    });
    await new Promise<void>((r) => server.listen(path, () => r()));
    cleanup.push(() => new Promise((r) => server.close(r)));
    expect(await ask(path, { op: 'list' })).toEqual({ ok: true, value: [{ name: 'box-a' }] });
    expect(frames).toEqual([{ v: 1, type: 'module.connect', id: 'executor', module: 'executors', hello: { op: 'list' } }]);
    expect(await ask(join(tmp(), 'none.sock'), { op: 'list' })).toMatchObject({ ok: false, code: 'unreachable' });
  });

  it('aio executor invite tells the owner what to run on that machine: aio exec join', async () => {
    const path = join(tmp(), 'aio.sock');
    const link = 'http://127.0.0.1:7443/executor/join/aioi_x';
    const server: Server = createServer((s) => {
      s.on('data', () => void s.write(`${JSON.stringify({ v: 1, type: 'result', id: 'executor', ok: true, value: { link, expiresAt: Date.UTC(2026, 0, 1), rejoin: false } })}\n`));
    });
    await new Promise<void>((r) => server.listen(path, () => r()));
    cleanup.push(() => new Promise((r) => server.close(r)));
    let out = '';
    const w = vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((out += String(s)), true));
    cleanup.push(() => w.mockRestore());
    const a: ModuleCliArgs = { options: {}, positionals: ['invite', 'box-a'], env: {}, socket: () => path };
    expect(await executorsModule.cli!.executor!.run(a)).toBe(0);
    w.mockRestore();
    expect(out).toBe(`${link}\n\nOn box-a: aio exec join '${link}'\nthen approve it: aio executor approve box-a. The link is valid until 2026-01-01T00:00:00.000Z.\n`);
  });

  it('aio panes clean: an exited tab and an earlier start\'s launcher by tab; an archived session\'s current agent without; an earlier start\'s live agent, a session in use and (without --unknown) an unknown one kept; --force passes refusals only #PL-9', async () => {
    const tab = (bid: string, cid: string, state: ExecPaneTab['state'], current: boolean, closable: boolean, why?: string): ExecPaneTab => ({ bid, cid, server: 'default', pane: `w1:${bid}`, state, current, closable, ...(why ? { why } : {}) });
    const tabs = [
      tab('p1', 'o1', 'exited', false, true),
      tab('p2', 'o2', 'running', false, true),
      tab('p3', 'o3', 'running', false, false, 'an agent agents-io started still runs there, not followed now: aio close <its session> ends it, or end it there'),
      tab('p4', 'o4', 'running', true, true),
      tab('p5', 'o5', 'running', true, true),
      tab('p6', 'o6', 'running', true, true),
    ];
    const keys: Record<string, string> = { p1: 's1', p2: 's2', p3: 's3', p4: 's-archived', p5: 's-in-use', p6: 's-unknown' };
    const sent: Record<string, unknown>[] = [];
    let answer: ((r: unknown) => void) | undefined;
    const host = {
      enroll: { list: () => [{ name: 'box-a', machineId: 'm1', state: 'approved' }] },
      machine: () => ({ name: 'box-a', machine_id: 'm1', state: 'approved' }),
      isLive: () => true,
      execInfo: () => ({ features: ['query', 'pane', 'pane.close'] }),
      query: async () => ({ ok: true, value: { tabs } }),
      bindingByBid: (bid: string) => ({ bid, session_key: keys[bid], machine_id: 'm1' }),
      result: () => new Promise((r) => (answer = r)),
      lastGen: () => 1,
      enqueue: (bid: string, op: string, cid: string, body: Record<string, unknown>) => {
        sent.push({ bid, op, ...body });
        queueMicrotask(() => answer?.({ t: 'res', cid, ok: true, value: { state: 'closed' } }));
      },
      pump: () => {},
      abandonCommand: () => {},
    } as unknown as ExecutorHost;
    const k = { sessions: { list: () => [{ sessionKey: 's-archived', archivedAt: 1 }, { sessionKey: 's-in-use' }, { sessionKey: 's1' }, { sessionKey: 's2' }, { sessionKey: 's3' }] } } as unknown as KernelContext;
    const out = await panesClean(k, host, { dryRun: false, force: false });
    expect(out.map((l) => [l.where, l.action, l.why])).toEqual([
      ['herdr w1:p1', 'closed', undefined],
      ['herdr w1:p2', 'closed', undefined],
      ['herdr w1:p3', 'kept', tabs[2]!.why],
      ['herdr w1:p4', 'closed', undefined],
      ['herdr w1:p5', 'kept', 'in use'],
      ['herdr w1:p6', 'kept', 'its session is unknown here: --unknown closes it'],
    ]);
    expect(sent).toEqual([
      { bid: 'p1', op: 'paneClose', gen: 1, why: 'clean', by: 'aio panes clean', tab: 'o1' },
      { bid: 'p2', op: 'paneClose', gen: 1, why: 'clean', by: 'aio panes clean', tab: 'o2' },
      { bid: 'p4', op: 'paneClose', gen: 1, why: 'clean', by: 'aio panes clean' },
    ]);
    // --unknown takes the unknown session's agent too (still with the refusals); --force alone does not, it only passes refusals.
    sent.length = 0;
    await panesClean(k, host, { dryRun: false, force: true });
    expect(sent.map((x) => [x.bid, x.force])).toEqual([
      ['p1', true],
      ['p2', true],
      ['p4', true],
    ]);
    sent.length = 0;
    await panesClean(k, host, { dryRun: false, force: false, unknown: true });
    expect(sent.map((x) => [x.bid, x.force])).toEqual([
      ['p1', undefined],
      ['p2', undefined],
      ['p4', undefined],
      ['p6', undefined],
    ]);
  });

  it('exposes pre-sync starting state and replay progress in placementMachines and listMachines without breaking state=away', async () => {
    const { host } = newHost();
    const { machineId } = await enrolled(host, 'box-start', 's'.repeat(22));
    const link: LinkHandle = {
      machineId,
      address: '127.0.0.1',
      live: false,
      send: () => undefined,
      close: () => undefined,
    };

    const welcome = host.register(link);
    expect(welcome.t).toBe('welcome');
    expect(placementMachines(host).find((m) => m.name === 'box-start')).toMatchObject({
      state: 'away',
      connectionState: 'away',
    });

    // Report pre-sync `starting` -> `replaying` progress before `hello`.
    host.reportStarting(link, {
      t: 'starting',
      stage: 'replaying',
      bytesDone: 1024,
      bytesTotal: 4096,
      records: 42,
      segmentsDone: 1,
      segmentsTotal: 2,
    });
    const pmStarting = placementMachines(host).find((m) => m.name === 'box-start') as PlacementMachine;
    expect(pmStarting.state).toBe('away');
    expect(pmStarting.connectionState).toBe('starting');
    expect(pmStarting.startup).toMatchObject({
      stage: 'replaying',
      bytesDone: 1024,
      bytesTotal: 4096,
      records: 42,
    });

    // `aio executor list` CLI formatting shows `starting (replaying ...)`.
    const path = join(tmp(), 'aio.sock');
    const server: Server = createServer((s) => {
      s.on('data', () =>
        void s.write(
          `${JSON.stringify({
            v: 1,
            type: 'result',
            id: 'executor',
            ok: true,
            value: [
              {
                name: 'box-start',
                machineId,
                state: 'approved',
                live: false,
                connectionState: 'starting',
                startup: pmStarting.startup,
                hostname: 'box-start.lan',
              },
            ],
          })}\n`,
        ),
      );
    });
    await new Promise<void>((r) => server.listen(path, () => r()));
    cleanup.push(() => new Promise((r) => server.close(r)));
    let out = '';
    const w = vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((out += String(s)), true));
    cleanup.push(() => w.mockRestore());
    const a: ModuleCliArgs = { options: {}, positionals: ['list'], env: {}, socket: () => path };
    expect(await executorsModule.cli!.executor!.run(a)).toBe(0);
    w.mockRestore();
    expect(out).toContain('box-start\tstarting (replaying, 1.0 KiB / 4.0 KiB, 42 records, 1/2 segments)\tbox-start.lan');

    // Verify `sync()` clears `starting` and `unregister()` clears `starting`.
    const res = host.sync(link, {
      t: 'hello',
      jid: `j_${'a'.repeat(26)}`,
      instanceId: `i_${'a'.repeat(26)}`,
      syncN: 0,
      exec: { impl: 'aio-exec', version: '0.1.0', features: [] },
      inventory: [],
      defaults: {},
      buffer: { state: 'ok', unackedBytes: 0 },
      bindings: [],
    });
    expect(res?.t).toBe('resume');
    link.live = true;
    const pmLive = placementMachines(host).find((m) => m.name === 'box-start')!;
    expect(pmLive.state).toBe('ready');
    expect(pmLive.connectionState).toBe('connected');
    expect(pmLive.startup).toBeUndefined();

    // Reconnect in starting mode, then unregister clears starting.
    link.live = false;
    host.unregister(link);
    const link2: LinkHandle = {
      machineId,
      address: '127.0.0.1',
      live: false,
      send: () => undefined,
      close: () => undefined,
    };
    expect(host.register(link2)).toMatchObject({ t: 'welcome', v: EXEC_VERSION });
    host.reportStarting(link2, { t: 'starting', stage: 'compacting', records: 10 });
    expect(host.startingOf(machineId)?.stage).toBe('compacting');
    host.unregister(link2);
    expect(host.startingOf(machineId)).toBeUndefined();
    expect(placementMachines(host).find((m) => m.name === 'box-start')).toMatchObject({
      state: 'away',
      connectionState: 'away',
    });
  });

  it('autoAdopt skips untrusted behind executors and connect({ op: "observed_warnings" }) reports them #C9', async () => {
    const { k } = kernel();
    const opened: string[] = [];
    const kWithAgents = {
      ...k,
      agents: { provide: () => {} },
      lanes: {
        has: () => false,
        open: async (sk: string) => {
          opened.push(sk);
        },
      },
      release: { version: '0.2.0' },
    } as unknown as KernelContext;
    const inst = executorsInstance(kWithAgents, { listen: { host: '127.0.0.1', port: 0 } }, { pollMs: 50 });
    await inst.start();
    cleanup.push(() => inst.stop());

    const host = ExecutorHost.of(k.db);
    const { machineId: oldId } = await enrolled(host, 'box-old', 'o'.repeat(22));
    const oldLink = new FakeLink(host, oldId);
    const entry = {
      ref: 'd_old1111111',
      harness: 'observe-claude',
      kind: 'claude-code',
      nativeId: 'nat-old-1',
      bound: true,
      live: true,
      startedAt: 1_700_000_000_000,
      where: { mux: 'none' as const, terminal: 'iTerm2' },
      state: 'idle' as const,
      input: 'none' as const,
    };
    oldLink.connect(hello({ exec: { impl: 'aio-exec', version: '0.1.0', features: [] }, observed: [entry], observedRev: 1 }));
    host.observed(oldLink, { t: 'observed', rev: 2, list: [entry] });
    await new Promise((r) => setTimeout(r, 20));
    expect(opened).toEqual([]);
    expect(ok(await inst.connect({ op: 'observed_warnings' }))).toEqual([
      { machine: 'box-old', warning: UNTRUSTED_OBSERVE_WARNING },
    ]);

    const { machineId: relId } = await enrolled(host, 'box-rel', 'r'.repeat(22));
    const relLink = new FakeLink(host, relId);
    const relEntry = { ...entry, ref: 'd_rel1111111', nativeId: 'nat-rel-1' };
    relLink.connect(
      hello({
        exec: { impl: 'aio-exec', version: '0.1.0', features: [EXEC_FEATURES.observeReliable] },
        observed: [relEntry],
        observedRev: 1,
      }),
    );
    host.observed(relLink, { t: 'observed', rev: 2, list: [relEntry] });
    await vi.waitFor(() => expect(opened).toEqual([adoptedSessionKey(undefined, relId, 'nat-rel-1')]));
  });

  it('auto-adopt converges at start over stored lists of live machines without any new frame', async () => {
    const { k } = kernel();
    const host = ExecutorHost.of(k.db);
    host.publicUrl = 'http://127.0.0.1:7443';
    const { machineId } = await enrolled(host, 'box-start-stored', 's'.repeat(22));
    const { machineId: awayId } = await enrolled(host, 'box-start-away', 'a'.repeat(22));
    const link = new FakeLink(host, machineId);
    const awayLink = new FakeLink(host, awayId);
    const mkEntry = (ref: string, nativeId: string, mux: 'herdr' | 'tmux' | 'none', bound = true): ExecObserved => ({
      ref,
      harness: 'observe-claude',
      kind: 'claude-code',
      ...(bound ? { nativeId } : {}),
      bound,
      live: true,
      startedAt: 1_700_000_000_000,
      where: mux === 'none' ? { mux: 'none', terminal: 'iTerm2' } : { mux, ...(mux === 'herdr' ? { server: 'default', pane: 'w1:p1' } : { pane: '%1' }) },
      state: 'idle',
      input: mux === 'herdr' ? 'pane' : 'none',
    });
    // Unbound duplicate carrying the same nativeId precedes the bound herdr entry (must not drop the bound sibling).
    const unboundDupHerdr: ExecObserved = {
      ...mkEntry('d_dup_unb_1', 'nat-herdr-1', 'herdr', false),
      nativeId: 'nat-herdr-1',
      note: 'the same conversation is open in another terminal',
    };
    const herdrEntry = mkEntry('d_h111111111', 'nat-herdr-1', 'herdr');
    const tmuxEntry = mkEntry('d_t111111111', 'nat-tmux-1', 'tmux');
    const noneEntry = mkEntry('d_n111111111', 'nat-none-1', 'none');
    const forgotEntry = mkEntry('d_f111111111', 'nat-forgot-1', 'herdr');
    const unboundEntry = mkEntry('d_u111111111', 'nat-unbound-1', 'herdr', false);
    const awayEntry = mkEntry('d_away111111', 'nat-away-1', 'herdr');

    // Pre-populate stored observed lists: one live machine and one away machine before executorsInstance.start().
    link.connect(hello({ exec: { impl: 'aio-exec', version: '0.1.0', features: [EXEC_FEATURES.observeReliable] }, observed: [unboundDupHerdr, herdrEntry, tmuxEntry, noneEntry, forgotEntry, unboundEntry], observedRev: 1 }));
    awayLink.connect(hello({ exec: { impl: 'aio-exec', version: '0.1.0', features: [EXEC_FEATURES.observeReliable] }, observed: [awayEntry], observedRev: 1 }));
    awayLink.close(1000, 'away');
    host.adoptObserved({ sessionKey: `observe:${machineId}/nat-forgot-1`, machineId, harness: 'observe-claude', nativeId: 'nat-forgot-1', by: 'owner' });
    host.observeEnded(`observe:${machineId}/nat-forgot-1`, 'forgotten');

    const opened: string[] = [];
    const kWithAgents = {
      ...k,
      agents: { provide: () => {} },
      lanes: {
        has: (sk: string) => opened.includes(sk),
        open: async (sk: string) => {
          opened.push(sk);
        },
      },
    } as unknown as KernelContext;
    const inst = executorsInstance(kWithAgents, { listen: { host: '127.0.0.1', port: 0 } }, { pollMs: 50 });
    await inst.start();
    cleanup.push(() => inst.stop());

    // Without any new observed frame, every bound entry converges, in a multiplexer or not (decision 68); away machine, forgotten, and unbound stay skipped.
    await vi.waitFor(() => expect([...opened].sort()).toEqual([adoptedSessionKey(undefined, machineId, 'nat-herdr-1'), adoptedSessionKey(undefined, machineId, 'nat-none-1'), adoptedSessionKey(undefined, machineId, 'nat-tmux-1')].sort()));
    await new Promise((r) => setTimeout(r, 20));
    expect(opened).toHaveLength(3);
  });

  it('after a handover, a machine that reconnects with an unchanged list converges via real WebSocket without any observed frame, in and out of a multiplexer', async () => {
    const dir = tmp('aio-handover-adopt-');
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbFile = join(dir, 'state.db');

    const muxEntry: ExecObserved = {
      ref: 'd_ho_mux_1',
      harness: 'observe-claude',
      kind: 'claude-code',
      nativeId: 'nat-handover-mux-1',
      bound: true,
      live: true,
      startedAt: 1_700_000_000_000,
      where: { mux: 'herdr', server: 'default', pane: 'w1:p2' },
      state: 'idle',
      input: 'pane',
    };
    const noneEntry: ExecObserved = {
      ref: 'd_ho_none_1',
      harness: 'observe-claude',
      kind: 'claude-code',
      nativeId: 'nat-handover-none-1',
      bound: true,
      live: true,
      startedAt: 1_700_000_000_000,
      where: { mux: 'none', terminal: 'iTerm2' },
      state: 'idle',
      input: 'none',
    };

    const connectWs = async (wsUrl: string, token: string, syncN: number) => {
      const u = new URL(wsUrl);
      u.hostname = '127.0.0.1';
      const ws = new WebSocket(u.toString(), [EXEC_SUBPROTOCOL], { headers: { Authorization: `Bearer ${token}` } });
      await new Promise<void>((resolve, reject) => {
        ws.once('error', reject);
        ws.on('message', (raw) => {
          const f = JSON.parse(raw.toString()) as { t?: string };
          if (f.t === 'welcome') {
            ws.send(
              JSON.stringify(
                hello({
                  syncN,
                  exec: { impl: 'aio-exec', version: '0.2.0', features: [EXEC_FEATURES.observeReliable] },
                  observed: [muxEntry, noneEntry],
                  observedRev: 3,
                }),
              ),
            );
          } else if (f.t === 'resume') {
            resolve();
          }
        });
      });
      return ws;
    };

    // Daemon 1: `box-a` is enrolled but never connects before the handover.
    const db1 = new DatabaseSync(dbFile);
    cleanup.push(() => db1.close());
    const log1 = new FakeLog();
    const opened1: string[] = [];
    const k1 = {
      id: 'executors',
      log: () => {},
      db: db1,
      events: (key: string, from?: number) => log1.events(key, from ?? 0),
      appendNative: () => {},
      stopping: () => false,
      agents: { provide: () => {} },
      lanes: {
        has: (sk: string) => opened1.includes(sk),
        open: async (sk: string) => {
          opened1.push(sk);
        },
      },
      release: { version: '0.2.0' },
    } as unknown as KernelContext;
    const inst1 = executorsInstance(k1, { listen: { host: '127.0.0.1', port: 0 } }, { pollMs: 50 });
    await inst1.start();
    const host1 = ExecutorHost.of(db1);
    const { machineId, token } = await enrolled(host1, 'box-a', 'h'.repeat(22));
    await new Promise((r) => setTimeout(r, 30));
    expect(opened1).toEqual([]);
    await inst1.stop({ handover: true });

    // Daemon 2 (after handover): same DB; `box-a` connects with its list in `hello` (no `observed` frame).
    const db2 = new DatabaseSync(dbFile);
    cleanup.push(() => db2.close());
    const log2 = new FakeLog();
    const opened2: string[] = [];
    const k2 = {
      id: 'executors',
      log: () => {},
      db: db2,
      events: (key: string, from?: number) => log2.events(key, from ?? 0),
      appendNative: () => {},
      stopping: () => false,
      agents: { provide: () => {} },
      lanes: {
        has: (sk: string) => opened2.includes(sk),
        open: async (sk: string) => {
          opened2.push(sk);
        },
      },
      release: { version: '0.2.0' },
    } as unknown as KernelContext;
    const inst2 = executorsInstance(k2, { listen: { host: '127.0.0.1', port: 0 } }, { pollMs: 50 });
    await inst2.start();
    cleanup.push(() => inst2.stop());
    // While `box-a` is still away after handover, its stored list must NOT be adopted yet.
    await new Promise((r) => setTimeout(r, 25));
    expect(opened2).toEqual([]);
    const ws2 = await connectWs((inst2.status() as { wsUrl: string }).wsUrl, token, 0);
    cleanup.push(() => ws2.close());

    const both = [adoptedSessionKey(undefined, machineId, 'nat-handover-mux-1'), adoptedSessionKey(undefined, machineId, 'nat-handover-none-1')].sort();
    await vi.waitFor(() => expect([...opened2].sort()).toEqual(both));
    await new Promise((r) => setTimeout(r, 30));
    expect([...opened2].sort()).toEqual(both);
  });

  it('auto-adopt is idempotent, reacts to trust/predicate changes, and bounds concurrency to AUTO_ADOPT_MAX_CONCURRENT', async () => {
    const { k } = kernel();
    const opened: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const releases: Array<() => void> = [];
    const kWithAgents = {
      ...k,
      agents: { provide: () => {} },
      lanes: {
        has: (sk: string) => opened.includes(sk),
        open: async (sk: string) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise<void>((r) => releases.push(r));
          inFlight -= 1;
          opened.push(sk);
        },
      },
      release: { version: '0.2.0' },
    } as unknown as KernelContext;
    const inst = executorsInstance(kWithAgents, { listen: { host: '127.0.0.1', port: 0 } }, { pollMs: 50 });
    await inst.start();
    cleanup.push(() => inst.stop());

    const host = ExecutorHost.of(k.db);
    const { machineId } = await enrolled(host, 'box-burst', 'b'.repeat(22));
    const entries: ExecObserved[] = Array.from({ length: 50 }, (_, i) => ({
      ref: `d_burst_${String(i).padStart(3, '0')}`,
      harness: 'observe-claude',
      kind: 'claude-code',
      nativeId: `nat-burst-${i}`,
      bound: true,
      live: true,
      startedAt: 1_700_000_000_000 + i,
      where: { mux: 'herdr', server: 'default', pane: `w1:p${i}` },
      state: 'idle',
      input: 'pane',
    }));

    // Initially untrusted (version 0.1.0 behind host 0.2.0 without observeReliable): nothing adopted.
    const link = new FakeLink(host, machineId);
    link.connect(hello({ exec: { impl: 'aio-exec', version: '0.1.0', features: [] }, observed: entries, observedRev: 1 }));
    host.becameLive(link);
    await new Promise((r) => setTimeout(r, 20));
    expect(releases).toHaveLength(0);
    expect(opened).toHaveLength(0);

    // Predicate change (host release version matches executor -> becomes trusted): triggers reconciliation without any new observed frame.
    host.configureUpdate({ version: '0.1.0' });
    await vi.waitFor(() => expect(releases.length).toBe(AUTO_ADOPT_MAX_CONCURRENT));
    expect(maxInFlight).toBe(AUTO_ADOPT_MAX_CONCURRENT);

    // Repeated reconciliations and identical observed frames while draining must stay idempotent and never exceed the bound.
    reconcileAutoAdopt(kWithAgents, host);
    host.observed(link, { t: 'observed', rev: 2, list: entries });
    await new Promise((r) => setTimeout(r, 10));
    expect(maxInFlight).toBe(AUTO_ADOPT_MAX_CONCURRENT);
    expect(releases.length).toBe(AUTO_ADOPT_MAX_CONCURRENT);

    // Drain all 50 in waves and assert bounded concurrency and exact once-each convergence.
    while (opened.length < 50) {
      const batch = releases.splice(0, releases.length);
      for (const r of batch) r();
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(maxInFlight).toBe(AUTO_ADOPT_MAX_CONCURRENT);
    expect(new Set(opened).size).toBe(50);
    expect(opened).toHaveLength(50);

    // One more reconcile + reconnect with unchanged list: still idempotent, 0 additional opens.
    reconcileAutoAdopt(kWithAgents, host);
    host.becameLive(link);
    await new Promise((r) => setTimeout(r, 20));
    expect(opened).toHaveLength(50);
  });

  it('with no observe config, follows every bound terminal of a trusted live machine as soon as it is listed, in a multiplexer or not, and never a forgotten or unbound one (decision 68) #OV-8', async () => {
    const { k } = kernel();
    // Nobody calls `session.adopt` here: the host opens the sessions itself.
    const opened: string[] = [];
    const kWithAgents = {
      ...k,
      agents: { provide: () => {} },
      lanes: {
        has: (sk: string) => opened.includes(sk),
        open: async (sk: string) => {
          opened.push(sk);
        },
      },
    } as unknown as KernelContext;
    // The config as a deployment writes it with no `observe` section at all.
    const cfg = executorsModule.config!.resolve({ listen: { host: '127.0.0.1', port: 0 } }, { where: 'executors', fail: (m: string) => { throw new Error(m); } } as never);
    expect(cfg).not.toHaveProperty('ignored');
    const inst = executorsInstance(kWithAgents, cfg, { pollMs: 50 });
    await inst.start();
    cleanup.push(() => inst.stop());

    const host = ExecutorHost.of(k.db);
    const { machineId } = await enrolled(host, 'box-follow', 'f'.repeat(22));
    const entry = (ref: string, nativeId: string | undefined, where: ExecObserved['where'], note?: string): ExecObserved => ({
      ref,
      harness: 'observe-claude',
      kind: 'claude-code',
      ...(nativeId !== undefined ? { nativeId } : {}),
      bound: nativeId !== undefined,
      live: true,
      startedAt: 1_700_000_000_000,
      where,
      state: 'idle',
      input: where.mux === 'herdr' ? 'pane' : 'none',
      ...(note !== undefined ? { note } : {}),
    });
    const herdr = entry('d_fol_herdr', 'nat-fol-herdr', { mux: 'herdr', server: 'default', pane: 'w1:p1' });
    const plain = entry('d_fol_plain', 'nat-fol-plain', { mux: 'none', terminal: 'iTerm2' });
    const forgotten = entry('d_fol_forgot', 'nat-fol-forgot', { mux: 'herdr', server: 'default', pane: 'w1:p2' });
    const unbound = entry('d_fol_unbound', undefined, { mux: 'herdr', server: 'default', pane: 'w1:p3' }, 'starting: no transcript yet');
    const forgotKey = `observe:${machineId}/nat-fol-forgot`;
    host.adoptObserved({ sessionKey: forgotKey, machineId, harness: 'observe-claude', nativeId: 'nat-fol-forgot', by: 'owner (cli)' });
    host.observeEnded(forgotKey, 'forgotten');

    const list = [herdr, plain, forgotten, unbound];
    const link = new FakeLink(host, machineId);
    link.connect(hello({ exec: { impl: 'aio-exec', version: '0.1.0', features: [EXEC_FEATURES.observeReliable] }, observed: list, observedRev: 1 }));
    host.observed(link, { t: 'observed', rev: 2, list });

    const herdrKey = adoptedSessionKey(undefined, machineId, 'nat-fol-herdr');
    const plainKey = adoptedSessionKey(undefined, machineId, 'nat-fol-plain');
    await vi.waitFor(() => expect([...opened].sort()).toEqual([herdrKey, plainKey].sort()));
    await new Promise((r) => setTimeout(r, 20));
    expect([...opened].sort()).toEqual([herdrKey, plainKey].sort());
    expect(host.observeRow(herdrKey)?.adopted_by).toBe('auto (listed)');
    expect(host.observeRow(plainKey)?.adopted_by).toBe('auto (listed)');
    expect(host.observeRow(forgotKey)?.forgotten_at).not.toBeNull();

    // Listed with a session key and chat `adopted`; the forgotten one stays `adoptable`, the unbound one not readable.
    const rows = placementMachines(host).find((m) => m.name === 'box-follow')!.observed!;
    const byRef = new Map(rows.map((r) => [r.ref, r]));
    expect(byRef.get('d_fol_herdr')).toMatchObject({ sessionKey: herdrKey, chat: { status: 'adopted' } });
    expect(byRef.get('d_fol_plain')).toMatchObject({ sessionKey: plainKey, chat: { status: 'adopted' } });
    expect(byRef.get('d_fol_forgot')?.sessionKey).toBeUndefined();
    expect(byRef.get('d_fol_forgot')?.chat?.status).toBe('adoptable');
    expect(byRef.get('d_fol_unbound')?.sessionKey).toBeUndefined();
    expect(byRef.get('d_fol_unbound')?.chat?.status).toBe('not_readable');
  });

  it('auto-adopt records error without spinning on same link, and retries cleanly after reconnect', async () => {
    const { k } = kernel();
    let fail = true;
    let attempts = 0;
    const opened: string[] = [];
    const kWithAgents = {
      ...k,
      agents: { provide: () => {} },
      lanes: {
        has: (sk: string) => opened.includes(sk),
        open: async (sk: string) => {
          attempts += 1;
          if (fail) throw Object.assign(new Error('transient busy'), { code: 'busy' });
          opened.push(sk);
        },
      },
    } as unknown as KernelContext;
    const inst = executorsInstance(kWithAgents, { listen: { host: '127.0.0.1', port: 0 } }, { pollMs: 50 });
    await inst.start();
    cleanup.push(() => inst.stop());

    const host = ExecutorHost.of(k.db);
    const { machineId } = await enrolled(host, 'box-retry', 'r'.repeat(22));
    const entry: ExecObserved = {
      ref: 'd_retry_1',
      harness: 'observe-claude',
      kind: 'claude-code',
      nativeId: 'nat-retry-1',
      bound: true,
      live: true,
      startedAt: 1_700_000_000_000,
      where: { mux: 'herdr', server: 'default', pane: 'w1:p9' },
      state: 'idle',
      input: 'pane',
    };
    const link = new FakeLink(host, machineId);
    link.connect(hello({ exec: { impl: 'aio-exec', version: '0.1.0', features: [EXEC_FEATURES.observeReliable] }, observed: [entry], observedRev: 1 }));
    host.becameLive(link);
    await vi.waitFor(() => expect(attempts).toBe(1));
    await vi.waitFor(() => expect(host.observedLists('box-retry')[0]?.adoptError?.code).toBe('busy'));

    // Further observed frames on the same link do NOT spin retries while adoptError is set.
    host.observed(link, { t: 'observed', rev: 2, list: [entry] });
    await new Promise((r) => setTimeout(r, 20));
    expect(attempts).toBe(1);

    // Reconnect clears machine adoptErrors and retries cleanly once.
    fail = false;
    host.becameLive(link);
    await vi.waitFor(() => expect(opened).toEqual([adoptedSessionKey(undefined, machineId, 'nat-retry-1')]));
    expect(attempts).toBe(2);
    expect(host.observedLists('box-retry')[0]?.adoptError).toBeUndefined();
  });

  it('stale in-flight auto-adopt failure across reconnect does not poison the new link and retries once settled', async () => {
    const { k } = kernel();
    let releaseFirst!: () => void;
    let calls = 0;
    const opened: string[] = [];
    const kWithAgents = {
      ...k,
      agents: { provide: () => {} },
      lanes: {
        has: (sk: string) => opened.includes(sk),
        open: async (sk: string) => {
          calls += 1;
          if (calls === 1) {
            await new Promise<void>((r) => (releaseFirst = r));
            throw Object.assign(new Error('old link dropped'), { code: 'away' });
          }
          opened.push(sk);
        },
      },
    } as unknown as KernelContext;
    const inst = executorsInstance(kWithAgents, { listen: { host: '127.0.0.1', port: 0 } }, { pollMs: 50 });
    await inst.start();
    cleanup.push(() => inst.stop());

    const host = ExecutorHost.of(k.db);
    const { machineId } = await enrolled(host, 'box-gen', 'g'.repeat(22));
    const entry: ExecObserved = {
      ref: 'd_gen_1',
      harness: 'observe-claude',
      kind: 'claude-code',
      nativeId: 'nat-gen-1',
      bound: true,
      live: true,
      startedAt: 1_700_000_000_000,
      where: { mux: 'herdr', server: 'default', pane: 'w1:p5' },
      state: 'idle',
      input: 'pane',
    };
    const link = new FakeLink(host, machineId);
    link.connect(hello({ exec: { impl: 'aio-exec', version: '0.1.0', features: [EXEC_FEATURES.observeReliable] }, observed: [entry], observedRev: 1 }));
    host.becameLive(link);
    await vi.waitFor(() => expect(calls).toBe(1));

    // Reconnect happens while attempt 1 is still in flight; then attempt 1 fails with a stale error.
    host.becameLive(link);
    releaseFirst();

    await vi.waitFor(() => expect(opened).toEqual([adoptedSessionKey(undefined, machineId, 'nat-gen-1')]));
    expect(calls).toBe(2);
    expect(host.observedLists('box-gen')[0]?.adoptError).toBeUndefined();
  });

  it('reconciles a non-live driven pane session onto a live hand-opened herdr terminal on executor hello without creating an observe: duplicate #RS-10', async () => {
    const { k } = kernel();
    const reopenedDriven: string[] = [];
    const openedObserve: string[] = [];
    const kWithDriven = {
      ...k,
      agents: { provide: () => {} },
      lanes: {
        has: () => false,
        open: async (sk: string) => {
          openedObserve.push(sk);
        },
      },
      reopenDrivenPane: async (sk: string) => {
        reopenedDriven.push(sk);
        return true;
      },
    } as unknown as KernelContext;
    // A host-driven session whose conversation is live in herdr is re-followed as itself, never as an `observe:` duplicate.
    const inst = executorsInstance(kWithDriven, { listen: { host: '127.0.0.1', port: 0 } }, { pollMs: 50 });
    await inst.start();
    cleanup.push(() => inst.stop());

    const host = ExecutorHost.of(k.db);
    const { machineId } = await enrolled(host, 'box-heal', 'h'.repeat(22));
    const m = host.machine('box-heal')!;
    const drivenKey = 's:driven:heal-1';
    const nativeId = 'nat-driven-heal-1';
    const row = host.pin(drivenKey, '@box-heal/claude', m);
    host.setBinding(row.bid, { esid: `e_${'a'.repeat(26)}`, nativeId });
    // Broken state: no live session attached to the driven binding (`drivenLive: false`).
    expect(host.drivenSessionForNative(machineId, nativeId)).toEqual({ sessionKey: drivenKey, live: false });

    const entry: ExecObserved = {
      ref: 'd_heal_1',
      harness: 'observe-claude',
      kind: 'claude-code',
      nativeId,
      bound: true,
      live: true,
      startedAt: 1_700_000_000_000,
      where: { mux: 'herdr', server: 'default', pane: 'w2:p7' },
      state: 'idle',
      input: 'pane',
    };
    const link = new FakeLink(host, machineId);
    link.connect(hello({ exec: { impl: 'aio-exec', version: '0.1.0', features: [EXEC_FEATURES.observeReliable] }, observed: [entry], observedRev: 1 }));
    host.becameLive(link);

    await vi.waitFor(() => expect(reopenedDriven).toEqual([drivenKey]));
    expect(openedObserve).toEqual([]);

    // Repeated identical observed frames on the same link do not spin reopenDrivenPane.
    host.observed(link, { t: 'observed', rev: 2, list: [entry] });
    await new Promise((r) => setTimeout(r, 20));
    expect(reopenedDriven).toEqual([drivenKey]);

    // A subsequent reconnect retries once if the driven session is still not live.
    host.becameLive(link);
    await vi.waitFor(() => expect(reopenedDriven).toEqual([drivenKey, drivenKey]));
    expect(openedObserve).toEqual([]);
  });

  it('re-follows an ended adopted session whose conversation is resumed in a new terminal as the same session, on any mux; a forgotten one stays forgotten #RS-10', async () => {
    const { k } = kernel();
    const opened: string[] = [];
    const kWithAgents = {
      ...k,
      agents: { provide: () => {} },
      lanes: {
        has: (sk: string) => opened.includes(sk),
        open: async (sk: string) => {
          opened.push(sk);
        },
      },
    } as unknown as KernelContext;
    const inst = executorsInstance(kWithAgents, { listen: { host: '127.0.0.1', port: 0 } }, { pollMs: 50 });
    await inst.start();
    cleanup.push(() => inst.stop());

    const host = ExecutorHost.of(k.db);
    const { machineId } = await enrolled(host, 'box-resume', 'r'.repeat(22));
    // An adopted session whose terminal exited, and one the owner forgot.
    const endedKey = `observe:${machineId}/nat-res-1`;
    host.adoptObserved({ sessionKey: endedKey, machineId, harness: 'observe-claude', nativeId: 'nat-res-1', by: 'owner (cli)' });
    host.observeEnded(endedKey, 'ended');
    const forgotKey = `observe:${machineId}/nat-forgot-2`;
    host.adoptObserved({ sessionKey: forgotKey, machineId, harness: 'observe-claude', nativeId: 'nat-forgot-2', by: 'owner (cli)' });
    host.observeEnded(forgotKey, 'forgotten');
    expect(host.observeRow(endedKey)?.ended_at).not.toBeNull();

    const entry = (ref: string, nativeId: string, where: ExecObserved['where']): ExecObserved => ({
      ref,
      harness: 'observe-claude',
      kind: 'claude-code',
      nativeId,
      bound: true,
      live: true,
      startedAt: 1_700_000_000_000,
      where,
      state: 'idle',
      input: 'pane',
    });
    const link = new FakeLink(host, machineId);
    link.connect(
      hello({
        exec: { impl: 'aio-exec', version: '0.1.0', features: [EXEC_FEATURES.observeReliable] },
        observed: [
          // Resumed in a plain terminal: followed again by the session that already owns it.
          entry('d_res_1', 'nat-res-1', { mux: 'none', terminal: 'iTerm2' }),
          entry('d_forgot_2', 'nat-forgot-2', { mux: 'herdr', server: 'default', pane: 'w1:p2' }),
          entry('d_new_3', 'nat-new-3', { mux: 'herdr', server: 'default', pane: 'w1:p3' }),
        ],
        observedRev: 1,
      }),
    );
    host.becameLive(link);

    const newKey = adoptedSessionKey(undefined, machineId, 'nat-new-3');
    await vi.waitFor(() => expect([...opened].sort()).toEqual([endedKey, newKey].sort()));
    expect(host.observeRow(endedKey)?.ended_at ?? null).toBeNull();
    expect(host.observeRow(endedKey)?.adopted_by).toBe('auto (re-follow)');
    expect(host.observeRow(newKey)?.adopted_by).toBe('auto (listed)');
    await new Promise((r) => setTimeout(r, 20));
    expect([...opened].sort()).toEqual([endedKey, newKey].sort());
    expect(host.observeRow(forgotKey)?.forgotten_at).not.toBeNull();
  });
});
