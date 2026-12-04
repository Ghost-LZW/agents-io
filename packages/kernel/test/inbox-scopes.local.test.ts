import { describe, expect, it } from 'vitest';
import { HostService } from '../src/host.js';
import { DaemonRecords } from '../src/records.js';
import { HostQueue, Router, WatchRegistry } from '@agents-io/session';
import type { BindingTable, Watch } from '@agents-io/protocol';

describe('HostService scopes.list and scopes.channels', () => {
  function setup(backendScopes = false) {
    const records = new DaemonRecords();
    const queue = new HostQueue();
    const watches = new WatchRegistry();
    const table: BindingTable = {
      version: '1',
      identities: [],
      bindings: [
        { id: 'r1', match: { channel: 'lark-bot', account: 'default', conversation: 'oc_123' }, on: 'dispatch', agent: 'reviewer', session: 'main' },
        { id: 'r2', match: { webhook: 'deploy' }, on: 'context', agent: 'reviewer', session: 'main' },
      ],
    };
    const w: Watch = {
      id: 'w1',
      source: { provider: 'gh' },
      target: { sessionKey: 'reviewer:main' },
      mode: 'trigger',
      createdBy: 'owner',
      createdAt: 1000,
    };
    watches.put(w);
    const router = new Router({
      agents: [{ name: 'reviewer', mode: 'interactive' }, { name: 'tasker', mode: 'task' }],
      defaultAgent: 'reviewer',
      config: table,
      watches,
    });
    const host = new HostService({
      token: 'host-tok',
      router,
      queue,
      records,
      runs: {} as never,
      deliver: async () => ({ ok: true, value: {} }),
      deliverUpdate: async () => ({ ok: true, value: {} }),
      ackMessage: async () => ({ ok: true, value: {} }),
      schedule: async () => ({ ok: true, value: {} }),
      history: async () => ({ ok: true, value: {} }),
      createConversation: async () => ({ ok: true, value: {} }),
      prepareSession: () => ({ ok: true, value: {} }),
      redispatch: async () => ({ ok: true, value: {} }),
      compactSession: async () => ({ ok: true, value: {} }),
      prewarmSession: async () => ({ ok: true, value: {} }),
      backends: {
        ids: () => ['alpha'],
        verify: (tok) => (tok === 'aiob_alpha' ? { id: 'alpha', keyId: 'k1', access: 'readwrite' } : undefined),
        current: () => true,
        history: () => false,
        scopes: (id) => id === 'alpha' && backendScopes,
        overview: (id) => id === 'alpha' && backendScopes,
      },
      log: () => {},
    });
    return { host, router, watches, queue, records };
  }

  function makePeer() {
    return {
      id: 'p1',
      send: () => {},
      request: async () => ({ ok: true, value: {} }),
      signal: new AbortController().signal,
    };
  }

  it('allows host token to query scopes.list and scopes.channels', async () => {
    const { host, router, watches, queue, records } = setup();
    const peer = makePeer();
    const hello = await host.handle(peer as never, { v: 1, type: 'host.hello', id: '1', token: 'host-tok', name: 'test-host' });
    expect(hello.ok).toBe(true);
    expect((hello as { ok: true; value: { features: string[] } }).value.features).toContain('inbox.scopes');

    const listed = await host.handle(peer as never, { v: 1, type: 'scopes.list', id: '2' });
    expect(listed.ok).toBe(true);
    expect((listed as { ok: true; value: { scopes: { id: string }[] } }).value.scopes).toEqual([
      { id: 'agent:reviewer', name: 'reviewer', agent: 'reviewer' },
    ]);

    const ch = await host.handle(peer as never, { v: 1, type: 'scopes.channels', id: '3', scope: 'agent:reviewer' });
    expect(ch.ok).toBe(true);
    expect((ch as { ok: true; value: { channels: unknown[] } }).value.channels).toEqual([
      expect.objectContaining({ source: 'agentsio', id: 'lark-bot:default:oc_123', from: 'binding', ruleId: 'r1' }),
      expect.objectContaining({ source: 'agentsio', webhook: 'deploy', from: 'binding', ruleId: 'r2' }),
      expect.objectContaining({ source: 'agentsio', provider: 'gh', from: 'watch', ruleId: 'w1' }),
    ]);

    const missing = await host.handle(peer as never, { v: 1, type: 'scopes.channels', id: '4', scope: 'agent:nope' });
    expect(missing).toMatchObject({ ok: false, code: 'not_found' });

    host.close();
    router.close();
    watches.close();
    queue.close();
    records.close();
  });

  it('gates backend key access to scopes behind backends.<id>.scopes', async () => {
    const denied = setup(false);
    const p1 = makePeer();
    const h1 = await denied.host.handle(p1 as never, { v: 1, type: 'host.hello', id: '1', token: 'aiob_alpha', name: 'a' });
    expect(h1.ok).toBe(true);
    expect((h1 as { ok: true; value: { features: string[] } }).value.features).not.toContain('inbox.scopes');
    const r1 = await denied.host.handle(p1 as never, { v: 1, type: 'scopes.list', id: '2' });
    expect(r1).toMatchObject({ ok: false, code: 'forbidden' });
    const o1 = await denied.host.handle(p1 as never, { v: 1, type: 'overview.read', id: '3' });
    expect(o1).toMatchObject({ ok: false, code: 'forbidden' });
    denied.host.close();
    denied.router.close();
    denied.watches.close();
    denied.queue.close();
    denied.records.close();

    const allowed = setup(true);
    const p2 = makePeer();
    const h2 = await allowed.host.handle(p2 as never, { v: 1, type: 'host.hello', id: '1', token: 'aiob_alpha', name: 'a' });
    expect(h2.ok).toBe(true);
    expect((h2 as { ok: true; value: { features: string[] } }).value.features).toContain('inbox.scopes');
    expect((h2 as { ok: true; value: { features: string[] } }).value.features).toContain('overview.read');
    const r2 = await allowed.host.handle(p2 as never, { v: 1, type: 'scopes.list', id: '2' });
    expect(r2.ok).toBe(true);
    const o2 = await allowed.host.handle(p2 as never, { v: 1, type: 'overview.read', id: '3' });
    expect(o2.ok).toBe(true);
    expect(JSON.stringify(o2)).not.toContain('aiob_alpha');
    expect(JSON.stringify(o2)).not.toContain('host-tok');
    allowed.host.close();
    allowed.router.close();
    allowed.watches.close();
    allowed.queue.close();
    allowed.records.close();
  });
});
