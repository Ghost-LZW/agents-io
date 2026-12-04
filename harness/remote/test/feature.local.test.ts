import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KernelContext, KernelOutcome, ModuleCliArgs } from '@agents-io/protocol';
import { ask, executorsInstance, executorsModule } from '../src/feature.js';
import { FakeLog, joinReq, tmp } from './helpers.js';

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
    expect(Object.keys(executorsModule.cli!)).toEqual(['executor', 'observe']);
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
});
