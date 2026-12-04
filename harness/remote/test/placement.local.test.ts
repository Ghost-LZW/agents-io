import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecInventoryEntry, ExecObserved, HarnessCaps, KernelContext, KernelOutcome } from '@agents-io/protocol';
import { executorsInstance, placementMachines } from '../src/feature.js';
import { observeSessionKey } from '../src/host.js';
import { observeAdapter } from '../src/observe.js';
import { RemoteHarness } from '../src/session.js';
import { enrolled, FakeLink, FakeLog, hello, newHost } from './helpers.js';

/*
 * Where a session runs, on the host's side of its executors (feature `session.placement`,
 * docs/design/session-placement §1.2.1, §1.2.3): `placeOf` of a `remote` instance and of the
 * observe adapter, from what the host keeps (no network); the machines the executors module lists
 * for the `machines` frame; the name `local` kept for the host's own machine.
 */

let cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

const CAPS: HarnessCaps = { steer: 'none', interrupt: true, approvals: true, questions: true, tokenDeltas: false, cancelQueued: false, injectWithoutTurn: false, resume: true, switchModelMidSession: true, switchProfileMidSession: true };
const inv = (name: string, kind: string, mode = 'drive'): ExecInventoryEntry => ({ name, kind, version: '1.0.0', mode, caps: CAPS, declares: {}, methods: [] });
const NATIVE = '5b1e0c2a-1111-4c2d-9e3f-0a1b2c3d4e5f';

describe('session placement on the executors side', () => {
  it('a remote session is on its machine: its name, id and hostname; the directory the instance names, else the machine\'s default; the kind behind the target from its inventory; an unknown machine only by name #PL-1', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host);
    new FakeLink(h.host, machineId).connect(hello({ inventory: [inv('claude', 'claude-code'), inv('observe-claude', 'claude-code', 'observe')], defaults: { cwd: '~/work' } }));
    const kernel = { db: h.db, events: h.log.events };
    const r = new RemoteHarness({ name: 'box', launch: { machine: 'box-a', target: 'claude' }, kernel, log: () => {} });
    expect(r.placeOf('s')).toEqual({ machine: 'box-a', machineId, hostname: 'box-a.lan', cwd: '~/work', target: 'claude', kind: 'claude-code' });
    const at = new RemoteHarness({ name: 'box-app', launch: { machine: 'box-a', target: 'claude', remoteCwd: '~/src/app' }, kernel, log: () => {} });
    expect(at.placeOf('s')).toMatchObject({ machine: 'box-a', cwd: '~/src/app' });
    // A machine the host does not know (yet): its name and target, nothing guessed.
    const none = new RemoteHarness({ name: 'z', launch: { machine: 'box-z', target: 'claude' }, kernel, log: () => {} });
    expect(none.placeOf('s')).toEqual({ machine: 'box-z', target: 'claude' });
  });

  it('an observed session is on the machine of its adoption, with the directory of its entry in that machine\'s last list; a machine named local is the host\'s own #PL-1', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host, 'local');
    const entry: ExecObserved = { ref: 'd_aaaaaaaaaa', harness: 'observe-claude', kind: 'claude-code', nativeId: NATIVE, bound: true, live: true, startedAt: 1, cwd: '~/src/app', where: { mux: 'herdr', server: 'default', pane: 'w1:p1' }, state: 'idle', input: 'none' };
    new FakeLink(h.host, machineId).connect(hello({ inventory: [inv('observe-claude', 'claude-code', 'observe')], observed: [entry], observedRev: 1 }));
    const key = observeSessionKey(machineId, NATIVE);
    h.host.adoptObserved({ sessionKey: key, machineId, harness: 'observe-claude', nativeId: NATIVE, by: 'test' });
    const k = { db: h.db, events: h.log.events, log: () => {} } as unknown as KernelContext;
    const a = observeAdapter(k, () => h.host);
    expect(a.placeOf(key)).toEqual({ machine: 'local', machineId, hostname: 'box-a.lan', cwd: '~/src/app', target: 'observe-claude', kind: 'claude-code', self: true });
    // Never adopted: not one of its sessions.
    expect(a.placeOf('observe:m_x/none')).toBeUndefined();
  });

  it('machines: each approved machine, ready or away since it was last seen; the kinds and driven instances, default directory and features of its last hello; its terminal agents with pane, native id, model id and adopting session, nothing else of an entry #PL-1', async () => {
    const h = newHost();
    const a = await enrolled(h.host, 'box-a');
    const b = await enrolled(h.host, 'box-b', 'm'.repeat(22));
    h.host.enroll.invite('box-c');
    const entry = { ref: 'd_aaaaaaaaaa', harness: 'observe-claude', kind: 'claude-code', nativeId: NATIVE, bound: true, live: true, startedAt: 7, cwd: '~/src/app', where: { mux: 'herdr', server: 'default', pane: 'w1:p1', extra: 'never listed' }, state: 'idle', input: 'pane', modelId: 'model-x', title: 'never listed' } as ExecObserved;
    new FakeLink(h.host, a.machineId).connect(
      hello({ inventory: [inv('claude', 'claude-code'), inv('cx', 'codex'), inv('observe-claude', 'claude-code', 'observe')], defaults: { cwd: '~' }, exec: { impl: 'aio-exec', version: '0.1.0', features: ['observe'] }, observed: [entry], observedRev: 1 }),
    );
    const key = observeSessionKey(a.machineId, NATIVE);
    h.host.adoptObserved({ sessionKey: key, machineId: a.machineId, harness: 'observe-claude', nativeId: NATIVE, by: 'test' });
    const lb = new FakeLink(h.host, b.machineId);
    lb.connect(hello({ inventory: [inv('claude', 'claude-code')] }));
    lb.close(1000, 'gone');

    const list = placementMachines(h.host);
    expect(list.map((m) => m.name)).toEqual(['box-a', 'box-b']);
    expect(list[0]).toEqual({
      name: 'box-a',
      self: false,
      hostname: 'box-a.lan',
      state: 'ready',
      kinds: ['claude-code', 'codex'],
      defaultCwd: '~',
      features: ['observe'],
      instances: [{ target: 'claude', kind: 'claude-code' }, { target: 'cx', kind: 'codex' }],
      observed: [
        {
          ref: 'd_aaaaaaaaaa',
          kind: 'claude-code',
          cwd: '~/src/app',
          startedAt: 7,
          where: { mux: 'herdr', server: 'default', pane: 'w1:p1' },
          pane: { mux: 'herdr', server: 'default', id: 'w1:p1' },
          nativeId: NATIVE,
          modelId: 'model-x',
          state: 'idle',
          input: 'pane',
          bound: true,
          sessionKey: key,
        },
      ],
    });
    expect(list[1]).toMatchObject({ name: 'box-b', state: 'away', lastSeen: expect.any(Number), kinds: ['claude-code'], observed: [] });
    expect(JSON.stringify(list)).not.toContain('never listed');
  });

  it('the module provides them while it runs; aio executor invite local is refused: it is this host\'s own machine', async () => {
    const db = new DatabaseSync(':memory:');
    const log = new FakeLog();
    const k = { id: 'executors', log: () => {}, db, events: (key: string, from?: number) => log.events(key, from ?? 0), appendNative: () => {}, stopping: () => false } as unknown as KernelContext;
    const inst = executorsInstance(k, { listen: { host: '127.0.0.1', port: 0 } }, { pollMs: 50 });
    expect(inst.placement.machines()).toEqual([]);
    await inst.start();
    cleanup.push(() => inst.stop());
    const r = inst.connect({ op: 'invite', name: 'local' }) as KernelOutcome;
    expect(r).toMatchObject({ ok: false, code: 'reserved' });
    expect(inst.connect({ op: 'invite', name: 'box-a' })).toMatchObject({ ok: true });
    // Invited, not approved: no machine a session can run on yet.
    expect(inst.placement.machines()).toEqual([]);
  });
});
