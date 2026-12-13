import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PROTOCOL_VERSION,
  type HarnessAdapter,
  type HarnessCaps,
  type HarnessEvent,
  type HarnessOpenArgs,
  type HarnessPlace,
  type HarnessSession,
  type InputRecord,
  type KernelContext,
  type ModuleManifest,
  type Origin,
} from '@agents-io/protocol';
import { FakeHarness } from '@agents-io/testkit';
import { coreRegistries } from '../src/core.js';
import { EMBEDDED_HARNESS, resolveConfig } from '../src/config.js';
import { Gateway } from '../src/gateway.js';
import { FrameConn, type FrameTransport } from '../src/local-server.js';
import { ModuleRegistry } from '../src/modules.js';
import { LOCAL_MACHINE } from '../src/placement.js';
import { cleanups, tmp, until } from './helpers.js';

const HOST_ID = 'h_abcdefgh23456723';
const MACHINE_A = 'm_aaaaaaaaaaaaaaaaaaaa';
const MACHINE_B = 'm_bbbbbbbbbbbbbbbbbbbb';

const CAPS: HarnessCaps = {
  steer: 'none',
  interrupt: true,
  approvals: true,
  questions: true,
  tokenDeltas: true,
  cancelQueued: false,
  injectWithoutTurn: false,
  resume: true,
  switchModelMidSession: false,
  switchProfileMidSession: false,
};

function makeConn(gw: Gateway) {
  const sent: Record<string, unknown>[] = [];
  const transport: FrameTransport = {
    write: (f) => {
      sent.push(f);
      return true;
    },
    drained: async () => {},
    gone: false,
    end: () => {},
  };
  const conn = new FrameConn(transport, gw, () => {});
  const send = async (frame: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const before = sent.length;
    conn.receive({ v: PROTOCOL_VERSION, ...frame });
    for (let i = 0; i < 50 && sent.length <= before; i++) {
      await new Promise((r) => setImmediate(r));
    }
    return sent[before]!;
  };
  return { conn, sent, send };
}

function makeObserveModule(places: Map<string, HarnessPlace>) {
  let kernelRef: KernelContext | undefined;
  const openSessions = new Map<string, { push: (e: HarnessEvent) => void; close: () => void }>();

  const adapter: HarnessAdapter = {
    id: 'observe-remote',
    async probe() {
      return { version: '1.0.0', caps: CAPS };
    },
    placeOf(sessionKey: string): HarnessPlace | undefined {
      return places.get(sessionKey);
    },
    async open(args: HarnessOpenArgs): Promise<HarnessSession> {
      const queue: HarnessEvent[] = [];
      let wake: (() => void) | undefined;
      let done = false;
      const push = (e: HarnessEvent) => {
        queue.push(e);
        const w = wake;
        wake = undefined;
        w?.();
      };
      const sessionKey = args.sessionKey ?? '';
      openSessions.set(sessionKey, {
        push,
        close: () => {
          done = true;
          const w = wake;
          wake = undefined;
          w?.();
        },
      });
      return {
        nativeId: () => args.resume ?? 'nat_default',
        async startTurn(turnId: string, _inputs: InputRecord[]) {
          push({ ts: Date.now(), turnId, level: 'summary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId } });
          push({ ts: Date.now(), turnId, level: 'summary', audience: 'answer', durability: 'durable', body: { t: 'text.snapshot', text: 'obs-reply', final: true } });
          push({ ts: Date.now(), turnId, level: 'summary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId, status: 'completed' } });
        },
        async *events(): AsyncIterable<HarnessEvent> {
          while (!done || queue.length > 0) {
            if (queue.length > 0) {
              yield queue.shift()!;
              continue;
            }
            await new Promise<void>((r) => {
              wake = r;
            });
          }
        },
        async close() {
          done = true;
          const w = wake;
          wake = undefined;
          w?.();
        },
      };
    },
  };

  const manifest: ModuleManifest<Record<string, never>> = {
    id: 'test-observe',
    kind: 'feature',
    needs: ['kernel:lanes', 'kernel:agents', 'kernel:records'],
    config: {
      section: 'testObserve',
      schema: {},
      defaultEnabled: true,
      resolve: () => ({}),
    },
    setup: (kernel) => {
      kernelRef = kernel;
      return {
        start: async () => {
          kernel.agents.provide?.('observe', adapter);
        },
      };
    },
  };
  return { manifest, kernel: () => kernelRef!, openSessions };
}

async function startWitnessWorld(opts: {
  controlAllow?: boolean;
  withMachineTable?: boolean;
} = {}) {
  const dir = tmp('aio-reach-witness-');
  const places = new Map<string, HarnessPlace>();
  const obsMod = makeObserveModule(places);
  const baseRegistries = coreRegistries();
  const registries = {
    ...baseRegistries,
    moduleRegistry: new ModuleRegistry([obsMod.manifest], { origin: 'builtin' }),
  };

  const socketPath = join(dir, 'run', 'aio.sock');
  const config = {
    ...resolveConfig(
      {
        dataDir: dir,
        cwd: dir,
        agents: { main: { harness: EMBEDDED_HARNESS, mode: 'interactive' } },
        policy: { owners: ['local:me'], timerMinSeconds: 60 },
        local: { principal: 'me', session: 'main' },
      },
      { env: {}, baseDir: dir, cwd: dir, ...registries },
    ),
    socketPath,
  };
  const harness = new FakeHarness(async (t) => {
    const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
    if (text.includes('FAIL_TURN')) throw new Error('boom');
    t.emit({ t: 'text.snapshot', text: `echo: ${text}`, final: true }, { audience: 'answer' });
  });
  const gw = await Gateway.start({
    config,
    ...registries,
    harness,
    listen: false,
    // Who may tell or ask whom is tested here; waking a session that does not listen (RF-24) is wake-on-tell.test.ts's.
    reachListen: { wakeable: () => false },
    ...(opts.controlAllow ? { policy: { control: async () => 'allow' as const } } : {}),
    logger: () => {},
  });
  cleanups.push(() => gw.stop());

  if (opts.withMachineTable !== false) {
    gw.records.db.exec(`
      CREATE TABLE IF NOT EXISTS module_executors_machines (
        tenant TEXT NOT NULL DEFAULT '',
        machine_id TEXT NOT NULL,
        name TEXT NOT NULL,
        state TEXT NOT NULL,
        PRIMARY KEY (tenant, machine_id)
      );
    `);
    gw.records.db
      .prepare("INSERT INTO module_executors_machines (tenant, machine_id, name, state) VALUES ('', ?, ?, 'approved')")
      .run(MACHINE_A, 'box-a');
    gw.records.db
      .prepare("INSERT INTO module_executors_machines (tenant, machine_id, name, state) VALUES ('', ?, ?, 'revoked')")
      .run(MACHINE_B, 'box-b');
  }

  return { dir, gw, obsMod, places, kernel: obsMod.kernel() };
}

async function seedInput(gw: Gateway, sessionKey: string, text: string): Promise<void> {
  const res = await gw.command(
    { type: 'input', sessionKey, input: { content: [{ type: 'text', text }] }, mode: 'queue' },
    gw.localOrigin(sessionKey),
  );
  if (!res.ok) throw new Error(`seedInput(${sessionKey}) failed: ${res.code} ${res.message}`);
}

const ownerOrigin: Origin = {
  kind: 'human',
  principal: { id: 'local:me', labels: ['owner'] },
  evidence: 'device_only',
  via: 'cli',
  adapter: 'local',
};

describe('Host standing & witness validation (RF-19, RF-20)', () => {
  it('enforces callerOf witness checks, serves a witnessed caller the operations of a token caller, and whoami via/harness #RF-19', async () => {
    const { gw, places, kernel } = await startWitnessWorld();

    // Seed a hosted session and a cold hosted session (log exists, no open lane).
    await seedInput(gw, 's:hosted', 'hello');
    gw.hub.append('s:cold', {
      ts: Date.now(),
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      body: { t: 'notice', code: 'other', message: 'cold hosted session' },
    });
    expect(gw.lanes.has('s:cold')).toBe(false);

    const unadopted = `observe:${MACHINE_A}/nat-unadopted`;
    const adopted = `observe:${MACHINE_A}/nat-adopted`;
    places.set(adopted, {
      machine: 'box-a',
      machineId: MACHINE_A,
      kind: 'claude-code',
      self: false,
    });
    await kernel.lanes.open(adopted, 'observe', { eager: true, resume: `${MACHINE_A}/nat-adopted` });

    // 1. Local untokened caller.whoami returns via: 'local'
    const ownerConn = makeConn(gw);
    expect(await ownerConn.send({ id: 'w-local', type: 'caller.whoami' })).toMatchObject({
      ok: true,
      value: { session: null, agent: null, machine: LOCAL_MACHINE, scope: 'owner', isolated: false, via: 'local' },
    });

    // 2. Token caller.whoami returns via: 'token'
    const hostedTok = gw.sessionTokens.mint({
      hostId: HOST_ID,
      sessionKey: 's:hosted',
      agent: 'main',
      machineId: null,
      bid: null,
    });
    expect(await gw.handleSessionRpc(hostedTok.token, 'caller.whoami', {}, { machineId: null })).toMatchObject({
      ok: true,
      value: { session: 's:hosted', agent: 'main', machine: LOCAL_MACHINE, scope: 'session', isolated: false, via: 'token' },
    });

    // 3. Witness caller.whoami returns via: 'process', harness, scope: 'session', machine name
    expect(
      await gw.handleSessionRpc({ as: { session: unadopted, harness: 'codex' } }, 'caller.whoami', {}, { machineId: MACHINE_A }),
    ).toMatchObject({
      ok: true,
      value: {
        session: unadopted,
        agent: 'observe',
        machine: 'box-a',
        scope: 'session',
        isolated: false,
        via: 'process',
        harness: 'codex',
      },
    });

    // 4. Both token & as, or neither -> bad_request
    expect(
      await gw.handleSessionRpc({ token: hostedTok.token, as: { session: unadopted } }, 'caller.whoami', {}, { machineId: null }),
    ).toMatchObject({ ok: false, code: 'bad_request', retryable: false });
    expect(await gw.handleSessionRpc({}, 'caller.whoami', {}, { machineId: null })).toMatchObject({
      ok: false,
      code: 'bad_request',
      retryable: false,
    });

    // 5. Forbidden for `as` with a non-provided key (hosted session key, main, run:)
    for (const nonProvided of ['s:hosted', 's:cold', 'main', 'run:r1']) {
      expect(
        await gw.handleSessionRpc({ as: { session: nonProvided, harness: 'claude-code' } }, 'caller.whoami', {}, { machineId: MACHINE_A }),
        `non-provided key ${nonProvided}`,
      ).toMatchObject({ ok: false, code: 'forbidden', retryable: false });
    }

    // 6. Null/empty machineId, unapproved/revoked machine (HX-3), unadopted cross-machine, malformed observe:, and adopted machine mismatch -> unauthorized
    expect(
      await gw.handleSessionRpc({ as: { session: unadopted, harness: 'codex' } }, 'caller.whoami', {}, { machineId: null }),
    ).toMatchObject({ ok: false, code: 'unauthorized', retryable: false });
    expect(
      await gw.handleSessionRpc({ as: { session: unadopted, harness: 'codex' } }, 'caller.whoami', {}, { machineId: '' }),
    ).toMatchObject({ ok: false, code: 'unauthorized', retryable: false });
    expect(
      await gw.handleSessionRpc({ as: { session: unadopted, harness: 'codex' } }, 'caller.whoami', {}, { machineId: MACHINE_B }),
    ).toMatchObject({ ok: false, code: 'unauthorized', retryable: false });

    // Approve MACHINE_B temporarily, then test unadopted cross-machine and adopted machine mismatch (both belong to MACHINE_A).
    gw.records.db.prepare("UPDATE module_executors_machines SET state = 'approved' WHERE machine_id = ?").run(MACHINE_B);
    expect(
      await gw.handleSessionRpc({ as: { session: unadopted, harness: 'codex' } }, 'caller.whoami', {}, { machineId: MACHINE_B }),
    ).toMatchObject({ ok: false, code: 'unauthorized', retryable: false });
    expect(
      await gw.handleSessionRpc({ as: { session: adopted, harness: 'claude-code' } }, 'caller.whoami', {}, { machineId: MACHINE_B }),
    ).toMatchObject({ ok: false, code: 'unauthorized', retryable: false });

    // Malformed `observe:` keys (empty nativeId or missing machineId/) -> unauthorized
    for (const malformed of ['observe:', `observe:${MACHINE_A}/`, 'observe:not-this-machine']) {
      expect(
        await gw.handleSessionRpc({ as: { session: malformed, harness: 'codex' } }, 'caller.whoami', {}, { machineId: MACHINE_A }),
        `malformed key ${malformed}`,
      ).toMatchObject({ ok: false, code: 'unauthorized', retryable: false });
    }

    // 7. Ended observed session -> unauthorized
    const endedObs = `observe:${MACHINE_A}/nat-ended`;
    places.set(endedObs, { machine: 'box-a', machineId: MACHINE_A, kind: 'claude-code', self: false });
    await kernel.lanes.open(endedObs, 'observe', { eager: true, resume: `${MACHINE_A}/nat-ended` });
    gw.hub.append(endedObs, {
      ts: Date.now(),
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: { t: 'notice', code: 'session_ended', message: 'closed' },
    });
    expect(gw.index.get(endedObs)?.endedAt).toEqual(expect.any(Number));
    expect(
      await gw.handleSessionRpc({ as: { session: endedObs, harness: 'claude-code' } }, 'caller.whoami', {}, { machineId: MACHINE_A }),
    ).toMatchObject({ ok: false, code: 'unauthorized', retryable: false });

    // 8. Decision 68: once proved, a witnessed caller gets the operations a token caller gets, with the
    // same per-op checks (no refusal of its own for a terminal session).
    const asObs = { as: { session: unadopted, harness: 'codex' } };
    const viaWitness = (op: string, body: Record<string, unknown>) => gw.handleSessionRpc(asObs, op, body, { machineId: MACHINE_A });

    const wAdd = await viaWitness('wait.add', { child: { sessionKey: 's:hosted' }, waiter: { session: unadopted } });
    expect(wAdd, 'wait.add').toMatchObject({ ok: true, value: { id: expect.any(String) } });
    const waitId = (wAdd as { ok: true; value: { id: string } }).value.id;
    const wList = await viaWitness('wait.list', {});
    expect(wList, 'wait.list').toMatchObject({ ok: true });
    expect(JSON.stringify((wList as { ok: true; value: unknown }).value)).toContain(waitId);
    expect(await viaWitness('wait.add', { child: { sessionKey: 's:hosted' }, waiter: { session: 's:hosted' } }), 'wait.add for another waiter').toMatchObject({
      ok: false,
      code: 'forbidden',
      message: `session ${unadopted} may only name { session: ${unadopted} } as waiter`,
    });

    const sPut = await viaWitness('schedule.put', { schedule: { when: { everyMinutes: 60 }, text: 'check in', action: 'turn' } });
    expect(sPut, 'schedule.put turn').toMatchObject({ ok: true, value: { schedule: { id: expect.any(String), target: { sessionKey: unadopted } } } });
    const scheduleId = (sPut as { ok: true; value: { schedule: { id: string } } }).value.schedule.id;
    expect(await viaWitness('schedule.list', {}), 'schedule.list').toMatchObject({
      ok: true,
      value: { schedules: [expect.objectContaining({ id: scheduleId })] },
    });
    expect(await viaWitness('schedule.put', { schedule: { when: { everyMinutes: 60 }, text: 'hi', action: 'message' } }), 'schedule.put message').toMatchObject({
      ok: false,
      code: 'forbidden',
      message: `session ${unadopted} cannot set message schedules`,
    });

    expect(await viaWitness('command', { command: { type: 'interrupt', sessionKey: 's:hosted' } }), 'command other than resolve').toMatchObject({
      ok: false,
      code: 'forbidden',
      message: 'session tokens may only send resolve commands',
    });

    for (const op of ['sessions', 'host.hello', 'module.connect', 'unknown.op']) {
      const r = await viaWitness(op, {});
      expect(r, `op ${op}`).toMatchObject({ ok: false, code: 'forbidden', message: `operation ${op} is not allowed for session tokens` });
      expect(r).not.toHaveProperty('detail');
    }

    // A terminal session the host follows can be given answer standing, like a hosted one.
    expect((gw as unknown as { heldByTerminal(k: string): boolean }).heldByTerminal(adopted)).toBe(true);
    expect(
      gw.rulesAdd(ownerOrigin, {
        id: 'terminal-answers',
        on: ['request'],
        when: { agents: ['main'] },
        steps: [{ after: '0s', target: { kind: 'agent', sessionKey: adopted }, standing: 'answer' }],
      }),
      'answer standing for a followed terminal',
    ).toMatchObject({ ok: true });

    // 9. The rest of the session operations run for witnessed sessions too
    const lAdd = await gw.handleSessionRpc(
      { as: { session: unadopted, harness: 'codex' } },
      'listen.add',
      { channel: { via: 'queue' }, kinds: ['tell', 'ask', 'session', 'answer', 'timer'] },
      { machineId: MACHINE_A },
    );
    expect(lAdd).toMatchObject({ ok: true, value: { target: unadopted } });
    const listenerId = (lAdd as { ok: true; value: { id: string } }).value.id;

    expect(
      await gw.handleSessionRpc({ as: { session: unadopted, harness: 'codex' } }, 'listen.list', {}, { machineId: MACHINE_A }),
    ).toMatchObject({ ok: true, value: { listeners: [expect.objectContaining({ id: listenerId })] } });

    expect(
      await gw.handleSessionRpc({ as: { session: unadopted, harness: 'codex' } }, 'listen.consent', { op: 'status' }, { machineId: MACHINE_A }),
    ).toMatchObject({ ok: true, value: { state: 'none' } });

    const tAdd = await gw.handleSessionRpc(
      { as: { session: unadopted, harness: 'codex' } },
      'listen.timer.add',
      { delayMs: 60_000, note: 'wake up' },
      { machineId: MACHINE_A },
    );
    expect(tAdd).toMatchObject({ ok: true, value: { target: unadopted, state: 'armed' } });
    const timerId = (tAdd as { ok: true; value: { id: string } }).value.id;

    expect(
      await gw.handleSessionRpc({ as: { session: unadopted, harness: 'codex' } }, 'listen.timer.list', {}, { machineId: MACHINE_A }),
    ).toMatchObject({ ok: true, value: [expect.objectContaining({ id: timerId })] });

    expect(
      await gw.handleSessionRpc({ as: { session: unadopted, harness: 'codex' } }, 'listen.timer.pause', { timerId }, { machineId: MACHINE_A }),
    ).toMatchObject({ ok: true, value: { id: timerId, state: 'paused' } });

    expect(
      await gw.handleSessionRpc({ as: { session: unadopted, harness: 'codex' } }, 'listen.timer.resume', { timerId }, { machineId: MACHINE_A }),
    ).toMatchObject({ ok: true, value: { id: timerId, state: 'armed' } });

    expect(
      await gw.handleSessionRpc({ as: { session: unadopted, harness: 'codex' } }, 'listen.timer.cancel', { timerId }, { machineId: MACHINE_A }),
    ).toMatchObject({ ok: true, value: { id: timerId, state: 'cancelled' } });

    expect(
      await gw.handleSessionRpc(
        { as: { session: unadopted, harness: 'codex' } },
        'listen.next',
        { once: true, waitMs: 0 },
        { machineId: MACHINE_A },
      ),
    ).toMatchObject({ ok: true, value: { items: [] } });

    expect(
      await gw.handleSessionRpc(
        { as: { session: unadopted, harness: 'codex' } },
        'session.tell',
        { target: 's:hosted', line: 'ping hosted' },
        { machineId: MACHINE_A },
      ),
    ).toMatchObject({ ok: true, value: { delivery: 'queued' } });

    expect(
      await gw.handleSessionRpc(
        { as: { session: unadopted, harness: 'codex' } },
        'session.ask',
        { target: 's:hosted', line: 'ask hosted', waiter: { session: unadopted } },
        { machineId: MACHINE_A },
      ),
    ).toMatchObject({ ok: true, value: { delivery: 'queued', waitId: expect.any(String) } });

    expect(
      await gw.handleSessionRpc({ as: { session: unadopted, harness: 'codex' } }, 'listen.stop', { listenerId }, { machineId: MACHINE_A }),
    ).toMatchObject({ ok: true, value: { id: listenerId, state: 'stopped' } });

    expect(
      await gw.handleSessionRpc({ as: { session: unadopted, harness: 'codex' } }, 'agents.list', {}, { machineId: MACHINE_A }),
    ).toMatchObject({
      ok: true,
      value: {
        agents: expect.arrayContaining([
          expect.objectContaining({ session: unadopted, you: true, can: [] }),
          expect.objectContaining({ session: 's:hosted', can: ['tell', 'ask'] }),
        ]),
      },
    });
  });

  it('enforces TargetInfo.projected, not_answerable, supportsExit, pane_required consent, and consent access rules #RF-20', async () => {
    const { gw, places, kernel } = await startWitnessWorld({ controlAllow: true });

    // Cold hosted session (log exists, no lane yet) -> projected: true, ask succeeds!
    gw.hub.append('s:cold', {
      ts: Date.now(),
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      body: { t: 'notice', code: 'other', message: 'cold hosted session' },
    });
    expect(gw.lanes.has('s:cold')).toBe(false);
    await seedInput(gw, 's:asker', 'hi');
    const coldAsk = await gw.listen.ask(ownerOrigin, {
      target: 's:cold',
      line: 'are you there?',
      from: 's:asker',
      waiter: { session: 's:asker' },
    });
    expect(coldAsk).toMatchObject({ ok: true, value: { delivery: 'queued', waitId: expect.any(String) } });

    // Unadopted observed session -> supportsExit: false, projected: false
    const unadopted = `observe:${MACHINE_A}/nat-unadopted-2`;
    // 1. Exit channel refused with not_yet when observed and harnessKind is unknown
    const exitAdd = await gw.handleSessionRpc(
      { as: { session: unadopted, harness: 'codex' } },
      'listen.add',
      { channel: { via: 'exit' } },
      { machineId: MACHINE_A },
    );
    expect(exitAdd).toMatchObject({ ok: false, code: 'not_yet' });

    // 2. Unadopted listen.consent request -> pane_required
    const consentReq = await gw.handleSessionRpc(
      { as: { session: unadopted, harness: 'codex' } },
      'listen.consent',
      { op: 'request' },
      { machineId: MACHINE_A },
    );
    expect(consentReq).toMatchObject({ ok: false, code: 'pane_required' });

    // 3. listen.consent can ONLY come from the session itself, owner, or host (never a non-owner peer even if mayOperate allows)
    const nonOwnerPeer: Origin = {
      kind: 'peer',
      principal: { id: 'external:helper', labels: ['external'] },
      evidence: 'device_only',
      via: 'external-helper',
      adapter: 'external-helper',
    };
    expect(await gw.listen.add(nonOwnerPeer, { target: 's:asker', channel: { via: 'queue' } })).toMatchObject({ ok: true });
    expect(await gw.listen.consent(nonOwnerPeer, { target: 's:asker', op: 'request' })).toMatchObject({
      ok: false,
      code: 'forbidden',
    });

    // 4. Unadopted target with active listener -> ask refused with not_answerable (never registers a wait)
    await gw.handleSessionRpc(
      { as: { session: unadopted, harness: 'codex' } },
      'listen.add',
      { channel: { via: 'queue' }, kinds: ['tell', 'ask'] },
      { machineId: MACHINE_A },
    );
    const askUnadopted = await gw.listen.ask(ownerOrigin, {
      target: unadopted,
      line: 'question',
      from: 's:asker',
      waiter: { session: 's:asker' },
    });
    expect(askUnadopted).toMatchObject({
      ok: false,
      code: 'not_answerable',
      message: expect.stringContaining('use aio tell; it can answer with aio tell <you>'),
    });

    // 5. Adopted observed session with open lane -> projected: true, ask works!
    const adopted = `observe:${MACHINE_A}/nat-adopted-2`;
    places.set(adopted, { machine: 'box-a', machineId: MACHINE_A, kind: 'claude-code', self: false });
    await kernel.lanes.open(adopted, 'observe', { eager: true, resume: `${MACHINE_A}/nat-adopted-2` });
    const askAdopted = await gw.listen.ask(ownerOrigin, {
      target: adopted,
      line: 'question to adopted',
      from: 's:asker',
      waiter: { session: 's:asker' },
    });
    expect(askAdopted).toMatchObject({ ok: true, value: { delivery: 'queued', waitId: expect.any(String) } });
  });

  it('covers the full ask/tell matrix (§4) and delivers ask --waiter me, answer-listener ask, and --for session --child for unadopted sessions #RF-19 #RF-20', async () => {
    const { gw, places, kernel } = await startWitnessWorld();

    const hosted = 's:hosted-target';
    const hostedAsker = 's:hosted-asker';
    await seedInput(gw, hosted, 'init hosted');
    await seedInput(gw, hostedAsker, 'init asker');

    const adopted = `observe:${MACHINE_A}/nat-adopted-m`;
    places.set(adopted, { machine: 'box-a', machineId: MACHINE_A, kind: 'claude-code', self: false });
    await kernel.lanes.open(adopted, 'observe', { eager: true, resume: `${MACHINE_A}/nat-adopted-m` });

    const unadoptedQuiet = `observe:${MACHINE_A}/nat-unadopted-quiet`;
    const unadoptedListening = `observe:${MACHINE_A}/nat-unadopted-listening`;

    // Unadopted listening session registers queue listener for tell/ask/session/answer
    expect(
      await gw.handleSessionRpc(
        { as: { session: unadoptedListening, harness: 'codex' } },
        'listen.add',
        { channel: { via: 'queue' }, kinds: ['tell', 'ask', 'session', 'answer'] },
        { machineId: MACHINE_A },
      ),
    ).toMatchObject({ ok: true });

    // Hosted asker registers an answer listener so its asks without explicit waiter also get a backing wait
    const hostedTok = gw.sessionTokens.mint({ hostId: HOST_ID, sessionKey: hostedAsker, agent: 'main', machineId: null, bid: null });
    expect(
      await gw.handleSessionRpc(hostedTok.token, 'listen.add', { channel: { via: 'queue' }, kinds: ['session', 'answer'] }, { machineId: null }),
    ).toMatchObject({ ok: true });

    // Adopted asker registers an answer listener too
    expect(
      await gw.handleSessionRpc(
        { as: { session: adopted, harness: 'claude-code' } },
        'listen.add',
        { channel: { via: 'queue' }, kinds: ['session', 'answer'] },
        { machineId: MACHINE_A },
      ),
    ).toMatchObject({ ok: true });

    const callAsker = (askerKind: 'hosted' | 'adopted' | 'unadopted', op: 'session.tell' | 'session.ask', body: Record<string, unknown>) => {
      if (askerKind === 'hosted') return gw.handleSessionRpc(hostedTok.token, op, body, { machineId: null });
      if (askerKind === 'adopted') return gw.handleSessionRpc({ as: { session: adopted, harness: 'claude-code' } }, op, body, { machineId: MACHINE_A });
      return gw.handleSessionRpc({ as: { session: unadoptedListening, harness: 'codex' } }, op, body, { machineId: MACHINE_A });
    };

    // Matrix: asker x target x {tell, ask}
    for (const asker of ['hosted', 'adopted', 'unadopted'] as const) {
      // Target = hosted (queued, ask succeeds with backing wait from answer listener)
      expect(await callAsker(asker, 'session.tell', { target: hosted, line: `tell from ${asker}` })).toMatchObject({
        ok: true,
        value: { delivery: 'queued' },
      });
      expect(await callAsker(asker, 'session.ask', { target: hosted, line: `ask from ${asker}` })).toMatchObject({
        ok: true,
        value: { delivery: 'queued', waitId: expect.any(String) },
      });

      // Target = hand-opened adopted
      if (asker !== 'adopted') {
        expect(await callAsker(asker, 'session.tell', { target: adopted, line: `tell adopted from ${asker}` })).toMatchObject({
          ok: true,
          value: { delivery: 'queued' },
        });
        expect(await callAsker(asker, 'session.ask', { target: adopted, line: `ask adopted from ${asker}` })).toMatchObject({
          ok: true,
          value: { delivery: 'queued', waitId: expect.any(String) },
        });
      }

      // Target = hand-opened unadopted WITHOUT listener -> unknown_recipient for both tell & ask
      expect(await callAsker(asker, 'session.tell', { target: unadoptedQuiet, line: 'ping quiet' })).toMatchObject({
        ok: true,
        value: { delivery: 'unknown_recipient' },
      });
      expect(await callAsker(asker, 'session.ask', { target: unadoptedQuiet, line: 'ask quiet' })).toMatchObject({
        ok: true,
        value: { delivery: 'unknown_recipient' },
      });

      // Target = hand-opened unadopted WITH listener -> tell queues, ask refuses not_answerable
      if (asker !== 'unadopted') {
        expect(await callAsker(asker, 'session.tell', { target: unadoptedListening, line: `tell listening from ${asker}` })).toMatchObject({
          ok: true,
          value: { delivery: 'queued' },
        });
        expect(await callAsker(asker, 'session.ask', { target: unadoptedListening, line: `ask listening from ${asker}` })).toMatchObject({
          ok: false,
          code: 'not_answerable',
        });
      }
    }

    // Drain existing items from unadoptedListening
    await gw.handleSessionRpc(
      { as: { session: unadoptedListening, harness: 'codex' } },
      'listen.next',
      { once: true, waitMs: 0 },
      { machineId: MACHINE_A },
    );

    // End-to-end delivery to an unadopted hand-opened session via:
    // (a) `ask` with explicit `--waiter me` ({ session: unadoptedWaiter })
    const unadoptedWaiter = `observe:${MACHINE_A}/nat-unadopted-waiter`;
    const hostedChild = 's:hosted-child-1';
    await seedInput(gw, hostedChild, 'init child 1');
    await until(() => gw.hub.log.read(hostedChild, 0).some((e) => e.body.t === 'turn.completed'));
    expect(
      await gw.handleSessionRpc(
        { as: { session: unadoptedWaiter, harness: 'codex' } },
        'session.ask',
        { target: hostedChild, line: 'compute x', waiter: { session: unadoptedWaiter } },
        { machineId: MACHINE_A },
      ),
    ).toMatchObject({ ok: true, value: { delivery: 'queued', waitId: expect.any(String) } });

    // (b) `listen.add` with `--for session --child <hosted>` from an unadopted hand-opened session
    const hostedChild2 = 's:hosted-child-2';
    await seedInput(gw, hostedChild2, 'init child 2');
    await until(() => gw.hub.log.read(hostedChild2, 0).some((e) => e.body.t === 'turn.completed'));
    expect(
      await gw.handleSessionRpc(
        { as: { session: unadoptedWaiter, harness: 'codex' } },
        'listen.add',
        { channel: { via: 'queue' }, kinds: ['session'], children: [hostedChild2] },
        { machineId: MACHINE_A },
      ),
    ).toMatchObject({ ok: true, value: { waitIds: [expect.any(String)] } });

    // Only a session listener covers an arbitrary turn. The ask stays pending until delivered.
    const c1Before = gw.hub.log.read(hostedChild, 0).filter((e) => e.body.t === 'turn.completed').length;
    const c2Before = gw.hub.log.read(hostedChild2, 0).filter((e) => e.body.t === 'turn.completed').length;
    await seedInput(gw, hostedChild, 'run turn');
    await seedInput(gw, hostedChild2, 'run turn 2');
    await until(() => gw.hub.log.read(hostedChild, 0).filter((e) => e.body.t === 'turn.completed').length > c1Before);
    await until(() => gw.hub.log.read(hostedChild2, 0).filter((e) => e.body.t === 'turn.completed').length > c2Before);
    gw.waits.dispatcher.pumpChild(hostedChild);
    gw.waits.dispatcher.pumpChild(hostedChild2);
    expect(gw.listen.manager.pendingCount(unadoptedWaiter)).toBe(1);
    expect(await gw.listen.add(ownerOrigin, { target: hostedChild, kinds: ['ask'], channel: { via: 'input' } })).toMatchObject({ ok: true });
    await until(() => gw.listen.manager.pendingCount(unadoptedWaiter) === 2);

    const pulled = await until(async () => {
      const r = await gw.handleSessionRpc(
        { as: { session: unadoptedWaiter, harness: 'codex' } },
        'listen.next',
        { once: true, waitMs: 0 },
        { machineId: MACHINE_A },
      );
      if (!r.ok) return false;
      const items = (r.value as { items: { kind: string; child?: string }[] }).items;
      return items.length >= 2 ? items : false;
    });
    expect(pulled.filter((i) => i.kind === 'session').map((i) => i.child).sort()).toEqual([hostedChild, hostedChild2]);
  });

  it('delivers listener-only session.ask to an unadopted session and removes only outstanding listener waits #RF-16 #RF-19', async () => {
    const { gw } = await startWitnessWorld();
    const unadoptedAsker = `observe:${MACHINE_A}/nat-unadopted-listener-ask`;
    const hostedChild = 's:hosted-listener-child';
    const hostedIdle = 's:hosted-listener-idle';
    await seedInput(gw, hostedChild, 'init child');
    await seedInput(gw, hostedIdle, 'init idle');
    await until(() => gw.hub.log.read(hostedChild, 0).some((e) => e.body.t === 'turn.completed'));
    await until(() => gw.hub.log.read(hostedIdle, 0).some((e) => e.body.t === 'turn.completed'));

    // Without active `session,answer` listener or explicit waiter -> no_waiter mentions `session,answer`
    expect(
      await gw.handleSessionRpc(
        { as: { session: unadoptedAsker, harness: 'codex' } },
        'session.ask',
        { target: hostedChild, line: 'no listener yet' },
        { machineId: MACHINE_A },
      ),
    ).toMatchObject({
      ok: false,
      code: 'no_waiter',
      message: expect.stringContaining('session,answer'),
    });

    // Register `session,answer` listener on unadoptedAsker
    const addRes = await gw.handleSessionRpc(
      { as: { session: unadoptedAsker, harness: 'codex' } },
      'listen.add',
      { channel: { via: 'queue' }, kinds: ['session', 'answer'] },
      { machineId: MACHINE_A },
    );
    expect(addRes).toMatchObject({ ok: true });
    const listenerId = (addRes as { ok: true; value: { id: string } }).value.id;

    // Listener-only ask (NO explicit waiter) on hostedChild and hostedIdle
    const askDoneRes = await gw.handleSessionRpc(
      { as: { session: unadoptedAsker, harness: 'codex' } },
      'session.ask',
      { target: hostedChild, line: 'compute listener reply' },
      { machineId: MACHINE_A },
    );
    expect(askDoneRes).toMatchObject({ ok: true, value: { delivery: 'queued', waitId: expect.any(String) } });
    const completedWaitId = (askDoneRes as { ok: true; value: { waitId: string } }).value.waitId;

    const askPendingRes = await gw.handleSessionRpc(
      { as: { session: unadoptedAsker, harness: 'codex' } },
      'session.ask',
      { target: hostedIdle, line: 'stay pending' },
      { machineId: MACHINE_A },
    );
    expect(askPendingRes).toMatchObject({ ok: true, value: { delivery: 'queued', waitId: expect.any(String) } });
    const pendingWaitId = (askPendingRes as { ok: true; value: { waitId: string } }).value.waitId;

    // A turn before the ask is admitted must leave the listener's wait active.
    const before = gw.hub.log.read(hostedChild, 0).filter((e) => e.body.t === 'turn.completed').length;
    await seedInput(gw, hostedChild, 'unrelated task');
    await until(() => gw.hub.log.read(hostedChild, 0).filter((e) => e.body.t === 'turn.completed').length > before);
    gw.waits.dispatcher.pumpChild(hostedChild);
    expect(gw.waits.dispatcher.registry.get(completedWaitId)?.state).toBe('active');
    expect(gw.listen.manager.pendingCount(unadoptedAsker)).toBe(0);
    expect(await gw.listen.add(ownerOrigin, { target: hostedChild, kinds: ['ask'], channel: { via: 'input' } })).toMatchObject({ ok: true });
    await until(() => gw.listen.manager.pendingCount(unadoptedAsker) === 1);
    const delivered = await gw.handleSessionRpc(
      { as: { session: unadoptedAsker, harness: 'codex' } },
      'listen.next',
      { once: true, waitMs: 0 },
      { machineId: MACHINE_A },
    );
    expect(delivered).toMatchObject({ ok: true, value: { items: [{ kind: 'session', child: hostedChild, event: 'turn' }] } });
    expect(gw.waits.dispatcher.registry.get(completedWaitId)?.state).toBe('done');

    // Stopping the listener drops only incomplete ask waits.
    const droppedIds: string[] = [];
    const origDrop = gw.waits.drop.bind(gw.waits);
    gw.waits.drop = (id: string) => {
      droppedIds.push(id);
      origDrop(id);
    };
    expect(
      await gw.handleSessionRpc({ as: { session: unadoptedAsker, harness: 'codex' } }, 'listen.stop', { listenerId }, { machineId: MACHINE_A }),
    ).toMatchObject({ ok: true, value: { id: listenerId, state: 'stopped' } });
    expect(droppedIds).toEqual([pendingWaitId]);
    expect(gw.waits.dispatcher.registry.get(completedWaitId)?.state).toBe('done');
    expect(gw.waits.dispatcher.registry.get(pendingWaitId)).toBeUndefined();
  });

  it('suppresses unsolicited owner turn notices when an unadopted observed session holds an active wait #RF-19 #RF-20', async () => {
    const { gw } = await startWitnessWorld();
    const unadoptedWaiter = `observe:${MACHINE_A}/nat-unadopted-suppress`;
    const hostedChild = 's:hosted-fail-child';
    await seedInput(gw, hostedChild, 'init child');
    await until(() => gw.hub.log.read(hostedChild, 0).some((e) => e.body.t === 'turn.completed'));

    expect(
      await gw.handleSessionRpc(
        { as: { session: unadoptedWaiter, harness: 'codex' } },
        'listen.add',
        { channel: { via: 'queue' }, kinds: ['session', 'answer'] },
        { machineId: MACHINE_A },
      ),
    ).toMatchObject({ ok: true });

    expect(
      await gw.handleSessionRpc(
        { as: { session: unadoptedWaiter, harness: 'codex' } },
        'session.ask',
        { target: hostedChild, line: 'FAIL_TURN' },
        { machineId: MACHINE_A },
      ),
    ).toMatchObject({ ok: true, value: { delivery: 'queued', waitId: expect.any(String) } });

    const before = gw.hub.log.read(hostedChild, 0).filter((e) => e.body.t === 'turn.completed').length;
    expect(await gw.listen.add(ownerOrigin, { target: hostedChild, kinds: ['ask'], channel: { via: 'input' } })).toMatchObject({ ok: true });
    await until(() => gw.hub.log.read(hostedChild, 0).filter((e) => e.body.t === 'turn.completed').length > before);
    gw.waits.dispatcher.pumpChild(hostedChild);

    const delivered = await until(async () => {
      const r = await gw.handleSessionRpc(
        { as: { session: unadoptedWaiter, harness: 'codex' } },
        'listen.next',
        { once: true, waitMs: 0 },
        { machineId: MACHINE_A },
      );
      if (!r.ok) return false;
      const items = (r.value as { items: { kind: string; child?: string; event?: string }[] }).items;
      return items.length >= 1 ? items : false;
    });
    expect(delivered).toEqual([expect.objectContaining({ kind: 'session', child: hostedChild, event: 'failed' })]);

    const ownerNotices = gw.waits.readFor('local:me', { all: true }).notices;
    expect(ownerNotices.filter((n) => n.eventId.startsWith(`turn-notice:${hostedChild}:`))).toEqual([]);
  });
});
