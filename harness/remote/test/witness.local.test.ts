import { afterEach, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { EXEC_HOST_FEATURES, type ExecObserved, type KernelAgentRpcRequest } from '@agents-io/protocol';
import { enrolled, FakeLink, hello, newHost, tmp, observeSessionKey } from './helpers.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

const obs = (overrides: Partial<ExecObserved> = {}): ExecObserved => ({
  ref: 'obs_1',
  harness: 'observe-codex',
  kind: 'codex',
  nativeId: 'nat_1',
  bound: true,
  live: true,
  startedAt: 1_700_000_000_000,
  where: { mux: 'none' },
  state: 'idle',
  input: 'unknown',
  ...overrides,
});

describe('Remote Host observed witness validation (RF-19)', () => {
  it('validates findLiveObservedByMachineId by machineId (never name), bound, live, machineLive, and forgotten, and forwards derived session/harness #RF-19', async () => {
    const dir = tmp('aio-hr-witness-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const { host } = newHost();
    const { machineId: machineA } = await enrolled(host, 'box-a');
    const { machineId: machineB } = await enrolled(host, 'box-b', 'b'.repeat(22));

    const linkA = new FakeLink(host, machineA);
    linkA.connect(hello());
    host.becameLive(linkA);

    const linkB = new FakeLink(host, machineB);
    linkB.connect(hello());
    host.becameLive(linkB);

    const welcomeA = linkA.frames('welcome')[0]!;
    expect(welcomeA.features).toContain(EXEC_HOST_FEATURES.agentRpcAs);

    const forwarded: KernelAgentRpcRequest[] = [];
    host.setReachCallbacks({
      agentRpc: async (req) => {
        forwarded.push(req);
        return { ok: true, value: { ok: true } };
      },
    });

    // 1. Entry not listed -> unauthorized
    expect(
      await host.handleRpc(
        linkA,
        { t: 'rpc', id: 'r-unlisted', as: { ref: 'obs_1', nativeId: 'nat_1' }, op: 'caller.whoami', body: {} },
        new AbortController().signal,
      ),
    ).toMatchObject({ ok: false, code: 'unauthorized', retryable: false });
    expect(host.findLiveObservedByMachineId(machineA, 'obs_1', 'nat_1')).toBeUndefined();

    // 2. Entry listed with bound: false -> unauthorized
    host.observed(linkA, { t: 'observed', rev: 1, list: [obs({ ref: 'obs_unbound', nativeId: 'nat_unbound', bound: false })] });
    expect(host.findLiveObservedByMachineId(machineA, 'obs_unbound', 'nat_unbound')).toBeUndefined();
    expect(
      await host.handleRpc(
        linkA,
        { t: 'rpc', id: 'r-unbound', as: { ref: 'obs_unbound', nativeId: 'nat_unbound' }, op: 'caller.whoami', body: {} },
        new AbortController().signal,
      ),
    ).toMatchObject({ ok: false, code: 'unauthorized', retryable: false });

    // 3. Entry listed with live: false -> unauthorized
    host.observed(linkA, { t: 'observed', rev: 2, list: [obs({ ref: 'obs_dead', nativeId: 'nat_dead', live: false })] });
    expect(host.findLiveObservedByMachineId(machineA, 'obs_dead', 'nat_dead')).toBeUndefined();
    expect(
      await host.handleRpc(
        linkA,
        { t: 'rpc', id: 'r-dead', as: { ref: 'obs_dead', nativeId: 'nat_dead' }, op: 'caller.whoami', body: {} },
        new AbortController().signal,
      ),
    ).toMatchObject({ ok: false, code: 'unauthorized', retryable: false });

    // 4. Entry listed & bound on machineB must NOT authorize linkA (keyed by machineId, never name)
    host.observed(linkB, { t: 'observed', rev: 1, list: [obs({ ref: 'obs_only_b', nativeId: 'nat_only_b' })] });
    expect(host.findLiveObservedByMachineId(machineA, 'obs_only_b', 'nat_only_b')).toBeUndefined();
    expect(
      await host.handleRpc(
        linkA,
        { t: 'rpc', id: 'r-wrong-machine', as: { ref: 'obs_only_b', nativeId: 'nat_only_b' }, op: 'caller.whoami', body: {} },
        new AbortController().signal,
      ),
    ).toMatchObject({ ok: false, code: 'unauthorized', retryable: false });

    // 5. Both token & as, or neither -> bad_request
    expect(
      await host.handleRpc(
        linkA,
        {
          t: 'rpc',
          id: 'r-both',
          token: `aios_h_abcdefgh23456723_${'a'.repeat(43)}`,
          as: { ref: 'obs_1', nativeId: 'nat_1' },
          op: 'caller.whoami',
          body: {},
        },
        new AbortController().signal,
      ),
    ).toMatchObject({ ok: false, code: 'bad_request', retryable: false });
    expect(
      await host.handleRpc(linkA, { t: 'rpc', id: 'r-neither', op: 'caller.whoami', body: {} }, new AbortController().signal),
    ).toMatchObject({ ok: false, code: 'bad_request', retryable: false });

    // 6. Happy path: live, bound, non-forgotten entry on machineA that the host follows forwards the session that follows it and harness;
    // one it does not follow yet is refused (adopt it first).
    host.observed(linkA, { t: 'observed', rev: 3, list: [obs({ ref: 'obs_ok', nativeId: 'nat_ok', kind: 'claude-code' })] });
    const found = host.findLiveObservedByMachineId(machineA, 'obs_ok', 'nat_ok');
    expect(found).toMatchObject({ machineId: machineA, ref: 'obs_ok', nativeId: 'nat_ok', kind: 'claude-code', bound: true, machineLive: true });
    expect(
      await host.handleRpc(linkA, { t: 'rpc', id: 'r-unfollowed', as: { ref: 'obs_ok', nativeId: 'nat_ok' }, op: 'caller.whoami', body: {} }, new AbortController().signal),
    ).toMatchObject({ ok: false, code: 'forbidden', retryable: false });
    const sessionKey = observeSessionKey(machineA, 'nat_ok');
    host.adoptObserved({ sessionKey, machineId: machineA, harness: 'observe-claude', nativeId: 'nat_ok', by: 'owner' });
    const okRes = await host.handleRpc(
      linkA,
      { t: 'rpc', id: 'r-ok', as: { ref: 'obs_ok', nativeId: 'nat_ok' }, op: 'caller.whoami', body: { probe: 1 } },
      new AbortController().signal,
    );
    expect(okRes).toMatchObject({ ok: true, value: { ok: true } });
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]).toMatchObject({
      as: { session: observeSessionKey(machineA, 'nat_ok'), harness: 'claude-code' },
      op: 'caller.whoami',
      body: { probe: 1 },
      machineId: machineA,
    });
    expect(forwarded[0]!.token).toBeUndefined();

    // 7. Forgotten entry -> unauthorized
    host.pin(sessionKey, '@box-a/observe-claude', host.machine('box-a')!);
    expect(host.observeForget(sessionKey, 'box-a')).toBe(true);
    expect(host.isForgottenNative(machineA, 'nat_ok')).toBe(true);
    expect(host.findLiveObservedByMachineId(machineA, 'obs_ok', 'nat_ok')).toBeUndefined();
    expect(
      await host.handleRpc(
        linkA,
        { t: 'rpc', id: 'r-forgotten', as: { ref: 'obs_ok', nativeId: 'nat_ok' }, op: 'caller.whoami', body: {} },
        new AbortController().signal,
      ),
    ).toMatchObject({ ok: false, code: 'unauthorized', retryable: false });

    // 8. Machine away -> unauthorized (using a fresh live entry on machineB before closing linkB)
    host.observed(linkB, { t: 'observed', rev: 2, list: [obs({ ref: 'obs_b2', nativeId: 'nat_b2', kind: 'codex' })] });
    expect(host.findLiveObservedByMachineId(machineB, 'obs_b2', 'nat_b2')).toBeDefined();
    linkB.close(1000, 'away');
    expect(host.findLiveObservedByMachineId(machineB, 'obs_b2', 'nat_b2')).toBeUndefined();
    expect(
      await host.handleRpc(
        linkB,
        { t: 'rpc', id: 'r-away', as: { ref: 'obs_b2', nativeId: 'nat_b2' }, op: 'caller.whoami', body: {} },
        new AbortController().signal,
      ),
    ).toMatchObject({ ok: false, code: 'unauthorized', retryable: false });

    // 9. Machine revoked -> unauthorized
    host.revoke('box-a', 'owner');
    host.observed(linkA, { t: 'observed', rev: 4, list: [obs({ ref: 'obs_rev', nativeId: 'nat_rev' })] });
    expect(host.findLiveObservedByMachineId(machineA, 'obs_rev', 'nat_rev')).toBeUndefined();
  });

  it('excludes subagents, rejects superseded links, and forwards the session that follows the entry, whatever its key says #P1-3 #P2-4', async () => {
    const { host } = newHost();
    const { machineId: machineA } = await enrolled(host, 'box-a');
    const { machineId: machineB } = await enrolled(host, 'box-b', 'b'.repeat(22));

    const linkA1 = new FakeLink(host, machineA);
    linkA1.connect(hello());
    host.becameLive(linkA1);

    const forwarded: KernelAgentRpcRequest[] = [];
    host.setReachCallbacks({
      agentRpc: async (req) => {
        forwarded.push(req);
        return { ok: true, value: { ok: true } };
      },
    });

    // (a) Subagent entries (sessionKind: 'subagent' or non-empty parent) are excluded from findLiveObservedByMachineId
    host.observed(linkA1, {
      t: 'observed',
      rev: 1,
      list: [
        { ...obs({ ref: 'obs_sub1', nativeId: 'nat_sub1' }), sessionKind: 'subagent' } as ExecObserved,
        { ...obs({ ref: 'obs_sub2', nativeId: 'nat_sub2' }), parent: 'nat_parent' } as ExecObserved,
        obs({ ref: 'obs_main', nativeId: 'nat_main', kind: 'codex' }),
      ],
    });
    expect(host.findLiveObservedByMachineId(machineA, 'obs_sub1', 'nat_sub1')).toBeUndefined();
    expect(host.findLiveObservedByMachineId(machineA, 'obs_sub2', 'nat_sub2')).toBeUndefined();
    expect(
      await host.handleRpc(
        linkA1,
        { t: 'rpc', id: 'r-sub1', as: { ref: 'obs_sub1', nativeId: 'nat_sub1' }, op: 'caller.whoami', body: {} },
        new AbortController().signal,
      ),
    ).toMatchObject({ ok: false, code: 'unauthorized', retryable: false });
    expect(
      await host.handleRpc(
        linkA1,
        { t: 'rpc', id: 'r-sub2', as: { ref: 'obs_sub2', nativeId: 'nat_sub2' }, op: 'caller.whoami', body: {} },
        new AbortController().signal,
      ),
    ).toMatchObject({ ok: false, code: 'unauthorized', retryable: false });

    // (b) Superseded LinkHandle is rejected while newer link is live (even if stale handle has live=true)
    host.adoptObserved({ sessionKey: 's:coder:mainmainmain', machineId: machineA, harness: 'observe-codex', nativeId: 'nat_main', by: 'owner' });
    const linkA2 = new FakeLink(host, machineA);
    linkA2.connect(hello({ observedRev: 2, observed: [obs({ ref: 'obs_main', nativeId: 'nat_main', kind: 'codex' })] }));
    host.becameLive(linkA2);
    expect(linkA1.closed?.reason).toBe('superseded');
    linkA1.live = true; // simulate stale handle check before close flag propagated
    expect(
      await host.handleRpc(
        linkA1,
        { t: 'rpc', id: 'r-stale-link', as: { ref: 'obs_main', nativeId: 'nat_main' }, op: 'caller.whoami', body: {} },
        new AbortController().signal,
      ),
    ).toMatchObject({ ok: false, code: 'unauthorized', retryable: false });
    expect(
      await host.handleRpc(
        linkA2,
        { t: 'rpc', id: 'r-new-link', as: { ref: 'obs_main', nativeId: 'nat_main' }, op: 'caller.whoami', body: {} },
        new AbortController().signal,
      ),
    ).toMatchObject({ ok: true, value: { ok: true } });

    // (c) The adoption on this machine is the session, whatever its key says (a key is an opaque id; the row is this machine's)
    const insideKey = `observe:${machineA}/custom-adopted-key`;
    host.adoptObserved({ sessionKey: insideKey, machineId: machineA, harness: 'observe-codex', nativeId: 'nat_inside', by: 'owner' });
    const outsideKey = `observe:${machineB}/cross-machine-key`;
    host.adoptObserved({ sessionKey: outsideKey, machineId: machineA, harness: 'observe-codex', nativeId: 'nat_outside', by: 'owner' });
    host.observed(linkA2, {
      t: 'observed',
      rev: 2,
      list: [
        obs({ ref: 'obs_inside', nativeId: 'nat_inside', kind: 'codex' }),
        obs({ ref: 'obs_outside', nativeId: 'nat_outside', kind: 'codex' }),
      ],
    });

    forwarded.length = 0;
    await host.handleRpc(
      linkA2,
      { t: 'rpc', id: 'r-inside', as: { ref: 'obs_inside', nativeId: 'nat_inside' }, op: 'caller.whoami', body: {} },
      new AbortController().signal,
    );
    await host.handleRpc(
      linkA2,
      { t: 'rpc', id: 'r-outside', as: { ref: 'obs_outside', nativeId: 'nat_outside' }, op: 'caller.whoami', body: {} },
      new AbortController().signal,
    );
    expect(forwarded).toHaveLength(2);
    expect(forwarded[0]!.as).toEqual({ session: insideKey, harness: 'codex' });
    expect(forwarded[1]!.as).toEqual({ session: outsideKey, harness: 'codex' });
  });
});
