import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import {
  EXEC_FEATURES,
  EXEC_HOST_FEATURES,
  EXEC_RPC_LIMITS,
  execCid,
  type ExecOpenCmd,
  type ExecRpc,
  type ExecRpcResult,
} from '@agents-io/protocol';
import { SessionTokenStore } from '../../../packages/kernel/src/session-tokens.js';
import { redactWireFrame } from '../src/host.js';
import { HostLink } from '../src/link.js';
import { enrolled, FakeLink, hello, newHost, tmp } from './helpers.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

class MockWs extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  readonly sent: Record<string, unknown>[] = [];
  closeCalls: { code: number; reason: string }[] = [];

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  ping(): void {}
  close(code: number, reason: string): void {
    this.closeCalls.push({ code, reason });
    this.readyState = 3;
    this.emit('close');
  }
  terminate(): void {
    this.readyState = 3;
  }
}

describe('Remote Host agent.rpc & session tokens (P0-6, P1-6)', () => {
  it('mints reachToken in memory only for fresh non-observe opens, skips rebind, binds esid, and revokes on machine revoke', async () => {
    const dir = tmp('aio-hr-rpc-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const { db, host, audits } = newHost();
    const tokens = new SessionTokenStore({ db });
    cleanups.push(() => tokens.close());

    let becameLiveCalls = 0;
    host.setReachCallbacks({
      sessionTokens: {
        mintSessionToken: (a) => tokens.mint({ ...a, agent: 'main' }),
        bindSessionTokenEsid: (h, e) => tokens.bindEsid(h, e),
        hasActiveSessionToken: (s, b) => tokens.hasActiveForBinding(s, b),
        revokeMachineTokens: (m) => tokens.revokeMachine(m),
        revokeBindingTokens: (b) => tokens.revokeBinding(b),
      },
      onBecameLive: () => {
        becameLiveCalls++;
      },
    });

    const { machineId } = await enrolled(host, 'box-a');
    const m = host.machine('box-a')!;
    const row = host.pin('s:remote1', 'remote-a', m);
    const link = new FakeLink(host, machineId);
    link.features = [EXEC_FEATURES.agentRpc];
    link.connect(hello({ exec: { impl: 'aio-exec', version: '0.1.0', features: [EXEC_FEATURES.agentRpc] } }));
    host.becameLive(link);
    expect(becameLiveCalls).toBe(1);

    // Welcome advertises agent.rpc and agent.rpc.as.
    const welcome = link.frames('welcome')[0]!;
    expect(welcome.features).toContain(EXEC_HOST_FEATURES.agentRpc);
    expect(welcome.features).toContain(EXEC_HOST_FEATURES.agentRpcAs);

    // Fresh open -> attaches reachToken ONLY on wire, never in outbox DB or audits!
    const cid1 = execCid.open(row.bid, host.hostEpoch, 1);
    host.enqueue(row.bid, 'open', cid1, {
      gen: 1,
      harness: 'worker',
      run: { harness: 'worker', model: 'm1', profile: 'default' },
    });
    host.pump();
    await new Promise((r) => setImmediate(r));

    const cmds = link.frames('cmd') as unknown as ExecOpenCmd[];
    expect(cmds).toHaveLength(1);
    const token1 = cmds[0]!.reachToken;
    expect(token1).toMatch(/^aios_h_[a-z2-7]{16}_[A-Za-z0-9_-]{43}$/);
    expect(tokens.verify(token1!, machineId)?.session_key).toBe('s:remote1');

    // Outbox row and audits never contain reachToken.
    const outboxRow = db.prepare('SELECT body_json FROM module_executors_outbox WHERE cid = ?').get(cid1) as { body_json: string };
    expect(outboxRow.body_json).not.toContain('reachToken');
    expect(outboxRow.body_json).not.toContain(token1!);
    expect(JSON.stringify(audits)).not.toContain(token1!);

    // Answer binds esid.
    const esid1 = `e_${'1'.repeat(26)}`;
    host.answer(link, { t: 'res', cid: cid1, ok: true, value: { esid: esid1, mode: 'opened' } });
    const rowAfter = db.prepare('SELECT esid FROM session_tokens WHERE session_key = ?').get('s:remote1') as { esid: string | null };
    expect(rowAfter.esid).toBe(esid1);

    // P0-6: Rebind with existing active token does NOT mint or attach reachToken.
    const cid2 = execCid.open(row.bid, host.hostEpoch, 2);
    host.enqueue(row.bid, 'open', cid2, {
      gen: 2,
      esid: esid1,
      harness: 'worker',
      run: { harness: 'worker', model: 'm1', profile: 'default' },
    });
    host.pump();
    await new Promise((r) => setImmediate(r));
    const cmds2 = link.frames('cmd') as unknown as ExecOpenCmd[];
    expect(cmds2).toHaveLength(2);
    expect(cmds2[1]!.reachToken).toBeUndefined();
    expect(tokens.verify(token1!, machineId)?.session_key).toBe('s:remote1');

    // Observe open does NOT receive reachToken.
    const obsKey = 'observe:m_test/native1';
    host.adoptObserved({ sessionKey: obsKey, machineId, harness: 'obs', nativeId: 'native1', by: 'owner' });
    const obsRow = host.pin(obsKey, 'obs', m);
    const obsCid = execCid.open(obsRow.bid, host.hostEpoch, 1);
    host.enqueue(obsRow.bid, 'open', obsCid, {
      gen: 1,
      harness: 'obs',
      resume: 'native1',
      run: { harness: 'obs', model: '', profile: 'default' },
    });
    host.pump();
    await new Promise((r) => setImmediate(r));
    const obsCmd = (link.frames('cmd') as unknown as ExecOpenCmd[]).find((c) => c.cid === obsCid)!;
    expect(obsCmd.reachToken).toBeUndefined();

    // Older peer without agent.rpc does NOT receive reachToken.
    const legacy = await enrolled(host, 'box-legacy', 'l'.repeat(22));
    const legacyRow = host.pin('s:legacy', 'remote-legacy', host.machine('box-legacy')!);
    const legacyLink = new FakeLink(host, legacy.machineId);
    legacyLink.features = [];
    legacyLink.connect(hello({ exec: { impl: 'aio-exec', version: '0.1.0', features: [] } }));
    const legCid = execCid.open(legacyRow.bid, host.hostEpoch, 1);
    host.enqueue(legacyRow.bid, 'open', legCid, {
      gen: 1,
      harness: 'worker',
      run: { harness: 'worker', model: 'm1', profile: 'default' },
    });
    host.pump();
    await new Promise((r) => setImmediate(r));
    const legCmd = legacyLink.frames('cmd')[0] as unknown as ExecOpenCmd;
    expect(legCmd.reachToken).toBeUndefined();

    // Machine revoke revokes tokens immediately.
    host.revoke('box-a', 'owner');
    expect(tokens.verify(token1!, machineId)).toBeUndefined();

    // redactWireFrame redacts both reachToken and token.
    expect(redactWireFrame({ t: 'cmd', reachToken: token1, x: 1 })).toEqual({ t: 'cmd', reachToken: '[redacted]', x: 1 });
    expect(redactWireFrame({ t: 'rpc', token: token1, op: 'caller.whoami' })).toEqual({ t: 'rpc', token: '[redacted]', op: 'caller.whoami' });
  });

  it('HostLink dispatches RPCs asynchronously, enforces 64 in-flight cap, payload caps, rpc.cancel, and onClose aborts (P1-6)', async () => {
    const { host } = newHost();
    const { machineId } = await enrolled(host, 'box-link');
    const ws = new MockWs();
    const link = new HostLink(ws as never, machineId, host, '127.0.0.1');

    // Bring link live via hello.
    ws.emit(
      'message',
      JSON.stringify(hello({ exec: { impl: 'aio-exec', version: '0.1.0', features: [EXEC_FEATURES.agentRpc] } })),
      false,
    );
    expect(link.live).toBe(true);

    const pendingHandlers: { id: string; signal: AbortSignal; resolve: (v: unknown) => void }[] = [];
    host.setReachCallbacks({
      agentRpc: (req) =>
        new Promise((resolve) => {
          if (req.op === 'huge.res') {
            return resolve({ ok: true, value: { data: 'x'.repeat(EXEC_RPC_LIMITS.maxResponseBytes + 100) } });
          }
          pendingHandlers.push({
            id: (req.body as { tag?: string })?.tag ?? req.op,
            signal: req.signal!,
            resolve: (v) => resolve({ ok: true, value: v }),
          });
        }),
    });

    const sampleToken = `aios_h_abcdefgh23456723_${'a'.repeat(43)}`;

    // Oversized request is rejected with payload_too_large.
    ws.emit(
      'message',
      JSON.stringify({
        t: 'rpc',
        id: 'rpc-big',
        token: sampleToken,
        op: 'listen.add',
        body: { pad: 'x'.repeat(EXEC_RPC_LIMITS.maxRequestBytes + 1024) },
      } satisfies ExecRpc),
      false,
    );
    expect(ws.sent.find((f) => f.t === 'rpc.res' && f.id === 'rpc-big')).toMatchObject({
      t: 'rpc.res',
      id: 'rpc-big',
      ok: false,
      error: { code: 'payload_too_large', retryable: false },
    });

    // Oversized response is rejected with payload_too_large.
    ws.emit(
      'message',
      JSON.stringify({ t: 'rpc', id: 'rpc-huge-res', token: sampleToken, op: 'huge.res', body: {} } satisfies ExecRpc),
      false,
    );
    await new Promise((r) => setImmediate(r));
    expect(ws.sent.find((f) => f.t === 'rpc.res' && f.id === 'rpc-huge-res')).toMatchObject({
      t: 'rpc.res',
      id: 'rpc-huge-res',
      ok: false,
      error: { code: 'payload_too_large', retryable: false },
    });

    // Fill 64 in-flight RPCs; 65th gets `busy` (retryable: true).
    for (let i = 0; i < EXEC_RPC_LIMITS.maxInFlightPerLink; i++) {
      ws.emit(
        'message',
        JSON.stringify({ t: 'rpc', id: `r-${i}`, token: sampleToken, op: 'listen.next', body: { tag: `r-${i}` } } satisfies ExecRpc),
        false,
      );
    }
    expect(pendingHandlers).toHaveLength(EXEC_RPC_LIMITS.maxInFlightPerLink);

    ws.emit(
      'message',
      JSON.stringify({ t: 'rpc', id: 'r-65', token: sampleToken, op: 'listen.next', body: {} } satisfies ExecRpc),
      false,
    );
    expect(ws.sent.find((f) => f.t === 'rpc.res' && f.id === 'r-65')).toMatchObject({
      t: 'rpc.res',
      id: 'r-65',
      ok: false,
      error: { code: 'busy', retryable: true },
    });

    // Cancel r-0 via rpc.cancel -> aborts its signal!
    ws.emit('message', JSON.stringify({ t: 'rpc.cancel', id: 'r-0' }), false);
    expect(pendingHandlers[0]!.signal.aborted).toBe(true);

    // Resolve r-1 out-of-order -> completes without blocking on others.
    pendingHandlers[1]!.resolve({ ok: true, tag: 'r-1' });
    await new Promise((r) => setImmediate(r));
    expect(ws.sent.find((f) => f.t === 'rpc.res' && f.id === 'r-1')).toMatchObject({
      t: 'rpc.res',
      id: 'r-1',
      ok: true,
      value: { ok: true, tag: 'r-1' },
    });

    // Closing link aborts all remaining in-flight RPCs.
    link.close(1000, 'done');
    expect(pendingHandlers[2]!.signal.aborted).toBe(true);
  });

  it('HostLink rejects ExecRpc with neither or both token/as, and ExecutorHost.handleRpc rejects unverified { as } with unauthorized #RF-18 #RF-19', async () => {
    const { host } = newHost();
    const { machineId } = await enrolled(host, 'box-auth');
    const ws = new MockWs();
    const link = new HostLink(ws as never, machineId, host, '127.0.0.1');

    ws.emit(
      'message',
      JSON.stringify(hello({ exec: { impl: 'aio-exec', version: '0.1.0', features: [EXEC_FEATURES.agentRpc] } })),
      false,
    );
    expect(link.live).toBe(true);

    let agentRpcCalled = 0;
    host.setReachCallbacks({
      agentRpc: async () => {
        agentRpcCalled += 1;
        return { ok: true, value: {} };
      },
    });

    const sampleToken = `aios_h_abcdefgh23456723_${'a'.repeat(43)}`;

    // 1. Neither token nor as -> bad_request
    ws.emit('message', JSON.stringify({ t: 'rpc', id: 'rpc-neither', op: 'caller.whoami', body: {} }), false);
    expect(ws.sent.find((f) => f.t === 'rpc.res' && f.id === 'rpc-neither')).toMatchObject({
      t: 'rpc.res',
      id: 'rpc-neither',
      ok: false,
      error: { code: 'bad_request', retryable: false },
    });

    // 2. Both token and as -> bad_request
    ws.emit(
      'message',
      JSON.stringify({
        t: 'rpc',
        id: 'rpc-both',
        token: sampleToken,
        as: { ref: 'obs_1', nativeId: 'nat_1' },
        op: 'caller.whoami',
        body: {},
      }),
      false,
    );
    expect(ws.sent.find((f) => f.t === 'rpc.res' && f.id === 'rpc-both')).toMatchObject({
      t: 'rpc.res',
      id: 'rpc-both',
      ok: false,
      error: { code: 'bad_request', retryable: false },
    });

    // 3. { as } without a matching live bound observed entry -> ExecutorHost.handleRpc fails closed with unauthorized (via HostLink and directly)
    ws.emit(
      'message',
      JSON.stringify({
        t: 'rpc',
        id: 'rpc-as-only',
        as: { ref: 'obs_1', nativeId: 'nat_1' },
        op: 'caller.whoami',
        body: {},
      } satisfies ExecRpc),
      false,
    );
    await new Promise((r) => setImmediate(r));
    expect(ws.sent.find((f) => f.t === 'rpc.res' && f.id === 'rpc-as-only')).toMatchObject({
      t: 'rpc.res',
      id: 'rpc-as-only',
      ok: false,
      error: { code: 'unauthorized', retryable: false },
    });

    const directRes = await host.handleRpc(
      link,
      { t: 'rpc', id: 'rpc-direct-as', as: { ref: 'obs_1', nativeId: 'nat_1' }, op: 'caller.whoami', body: {} },
      new AbortController().signal,
    );
    expect(directRes).toMatchObject({
      ok: false,
      code: 'unauthorized',
      retryable: false,
    });
    expect(agentRpcCalled).toBe(0);
  });
});
