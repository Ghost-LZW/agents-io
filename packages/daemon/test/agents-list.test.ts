import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AGENTS_LIST_LIMIT,
  type HarnessAdapter,
  type HarnessCaps,
  type HarnessEvent,
  type HarnessOpenArgs,
  type HarnessPlace,
  type HarnessSession,
  type ModuleManifest,
  type PlacementMachine,
} from '@agents-io/protocol';
import { FakeHarness } from '@agents-io/testkit';
import { Gateway, LocalClient, ModuleRegistry, resolveConfig, shortenHome } from '@agents-io/kernel';
import { builtinHarnesses, builtinModules } from '../src/bundle.js';
import { cli } from './cli-helpers.js';

const HOST_ID = 'h_abcdefgh23456723';
const MACHINE_ID = 'm_aaaaaaaaaaaaaaaaaaaa';
const MACHINE_NAME = 'box-a';
const AWAY_MACHINE_ID = 'm_bbbbbbbbbbbbbbbbbbbb';
const AWAY_MACHINE_NAME = 'box-away';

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

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function tmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'aio-agents-list-'));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

function makeTestObserveModule(opts: {
  machines: PlacementMachine[];
  places: Map<string, HarnessPlace>;
}) {
  const adapter: HarnessAdapter = {
    id: 'observe-remote',
    async probe() {
      return { version: '1.0.0', caps: CAPS };
    },
    placeOf(sessionKey: string): HarnessPlace | undefined {
      return opts.places.get(sessionKey);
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
      return {
        nativeId: () => args.resume ?? 'nat_default',
        async startTurn(turnId: string) {
          push({ ts: Date.now(), turnId, level: 'summary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId } });
          push({ ts: Date.now(), turnId, level: 'summary', audience: 'answer', durability: 'durable', body: { t: 'text.snapshot', text: 'obs-ok', final: true } });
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
    id: 'test-observe-placement',
    kind: 'feature',
    needs: ['kernel:agents'],
    config: {
      section: 'testObservePlacement',
      schema: {},
      defaultEnabled: true,
      resolve: () => ({}),
    },
    setup: (kernel) => ({
      start: async () => {
        kernel.agents.provide?.('observe', adapter);
      },
      placement: {
        machines: () => opts.machines,
      },
    }),
  };

  return { manifest };
}

async function seedHostedSession(gw: Gateway, sessionKey: string, title?: string): Promise<void> {
  gw.hub.append(sessionKey, {
    ts: Date.now(),
    level: 'summary',
    audience: 'participants',
    durability: 'durable',
    body: {
      t: 'input.admitted',
      inputId: `in_${sessionKey}`,
      mode: 'queue',
      input: {
        inputId: `in_${sessionKey}`,
        origin: { kind: 'human', principal: { id: 'local:me', labels: ['owner'] }, evidence: 'daemon', via: 'local' },
        content: [{ type: 'text', text: `secret prompt content for ${sessionKey}` }],
        mode: 'queue',
        channelContext: {},
      },
    },
  });
  if (title) {
    await gw.sessionRename(
      { sessionKey, title },
      { kind: 'human', principal: { id: 'local:me', labels: ['owner'] }, evidence: 'daemon', via: 'local' },
    );
  }
}

describe('agents.list / aio agents (#RF-21)', () => {
  it('enforces session-scope vs owner visibility, unadopted machineId join, OV-8 no-titles, zero hub.log writes, and isolated/shared refusal; a hand-opened caller reads only what it can tell #RF-21 #RF-22 #RF-23', async () => {
    const dir = tmpDir();
    const socketPath = join(dir, 'aio.sock');
    const homeObsCwd = join(homedir(), 'work', 'unadopted-proj');

    const unadoptedSelf = `observe:${MACHINE_ID}/nat-self`;
    const unadoptedListening = `observe:${MACHINE_ID}/nat-listening`;
    const unadoptedAway = `observe:${AWAY_MACHINE_ID}/nat-away`;
    const unadoptedSilent = `observe:${MACHINE_ID}/nat-silent`;
    const adoptedListening = `observe:${MACHINE_ID}/nat-adopted-listening`;
    const adoptedSilent = `observe:${MACHINE_ID}/nat-adopted-silent`;

    const machines: PlacementMachine[] = [
      {
        name: MACHINE_NAME,
        machineId: MACHINE_ID,
        self: false,
        state: 'ready',
        kinds: ['claude-code'],
        observed: [
          {
            ref: 'obs_self',
            kind: 'claude-code',
            nativeId: 'nat-self',
            bound: true,
            cwd: homeObsCwd,
            state: 'running',
            input: 'none',
            hosting: 'terminal',
            chat: { status: 'unadopted' },
          },
          {
            ref: 'obs_list',
            kind: 'codex',
            nativeId: 'nat-listening',
            bound: true,
            cwd: homeObsCwd,
            state: 'idle',
            input: 'none',
            hosting: 'terminal',
            chat: { status: 'unadopted' },
          },
          {
            ref: 'obs_silent',
            kind: 'claude-code',
            nativeId: 'nat-silent',
            bound: true,
            cwd: '/tmp/silent',
            state: 'idle',
            input: 'none',
            hosting: 'terminal',
            chat: { status: 'unadopted' },
          },
          {
            ref: 'obs_adopted_l',
            kind: 'claude-code',
            nativeId: 'nat-adopted-listening',
            bound: true,
            cwd: '/tmp/adopted-l',
            state: 'idle',
            input: 'pane',
            hosting: 'terminal',
            sessionKey: adoptedListening,
            chat: { status: 'adopted' },
          },
          {
            ref: 'obs_adopted_s',
            kind: 'claude-code',
            nativeId: 'nat-adopted-silent',
            bound: true,
            cwd: '/tmp/adopted-s',
            state: 'idle',
            input: 'pane',
            hosting: 'terminal',
            sessionKey: adoptedSilent,
            chat: { status: 'adopted' },
          },
        ],
      },
      {
        name: AWAY_MACHINE_NAME,
        machineId: AWAY_MACHINE_ID,
        self: false,
        state: 'away',
        lastSeen: 1000,
        kinds: ['claude-code'],
        observed: [
          {
            ref: 'obs_away',
            kind: 'claude-code',
            nativeId: 'nat-away',
            bound: true,
            cwd: '/tmp/away',
            state: 'running',
            input: 'none',
            hosting: 'terminal',
            chat: { status: 'unadopted' },
          },
        ],
      },
    ];

    const places = new Map<string, HarnessPlace>([
      [adoptedListening, { machine: MACHINE_NAME, self: false, kind: 'claude-code', cwd: '/tmp/adopted-l', nativeId: 'nat-adopted-listening' }],
      [adoptedSilent, { machine: MACHINE_NAME, self: false, kind: 'claude-code', cwd: '/tmp/adopted-s', nativeId: 'nat-adopted-silent' }],
    ]);
    const obsMod = makeTestObserveModule({ machines, places });

    const moduleRegistry = new ModuleRegistry([
      ...builtinModules.modules,
      { manifest: obsMod.manifest, origin: 'module' as const },
    ]);

    const harness = new FakeHarness(async (t) => {
      t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
    });

    const config = resolveConfig(
      {
        dataDir: dir,
        socketPath,
        harness: { use: 'claude-code' },
        agents: {
          main: { harness: 'claude-code', mode: 'interactive' },
        },
        policy: { owners: ['local:me'] },
        local: { principal: 'me', session: 'main' },
        testObservePlacement: {},
      },
      { env: {}, baseDir: dir, cwd: dir, harnessRegistry: builtinHarnesses, moduleRegistry },
    );

    const gw = await Gateway.start({
      config,
      harness,
      harnessRegistry: builtinHarnesses,
      moduleRegistry,
      logger: () => {},
    });
    cleanups.push(() => gw.stop());

    // Ensure machineId is marked approved for witnessed RPCs.
    gw.records.db.exec(`
      CREATE TABLE IF NOT EXISTS module_executors_machines (
        tenant TEXT NOT NULL DEFAULT '',
        machine_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        state TEXT NOT NULL,
        token_hash TEXT,
        hostname TEXT,
        created_at INTEGER NOT NULL,
        approved_at INTEGER,
        revoked_at INTEGER,
        last_seen INTEGER
      );
    `);
    gw.records.db
      .prepare('INSERT OR REPLACE INTO module_executors_machines (tenant, machine_id, name, state, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('', MACHINE_ID, MACHINE_NAME, 'approved', Date.now());

    // Seed hosted sessions:
    // - s:caller (normal hosted, listening: [])
    // - s:peer (normal hosted, active listener, explicit title that must NEVER leak)
    // - s:archived (archived -> never shown)
    // - s:ended (ended -> excluded from session scope, shown with can: [] to owner)
    // - s:group:shared (shared -> excluded from session scope)
    // - s:isolated (isolated -> excluded from session scope)
    // - run:job-1 (run: -> excluded from session scope)
    await seedHostedSession(gw, 's:caller', 'Caller Secret Title');
    await seedHostedSession(gw, 's:peer', 'Peer Secret Title');
    gw.hub.append('s:peer', {
      ts: Date.now(), level: 'detail', audience: 'commentary', durability: 'durable', visibility: 'participants',
      body: { t: 'item.completed', item: {
        itemId: 'wf1', type: 'subagent', status: 'completed', title: 'Private task text',
        detail: { kind: 'subagent', agentType: 'workflow', background: true, run: 'running', agentId: 'wf-private' },
      } },
    });
    await seedHostedSession(gw, 's:archived', 'Archived Secret Title');
    await seedHostedSession(gw, 's:ended', 'Ended Secret Title');
    await seedHostedSession(gw, 's:group:shared', 'Shared Secret Title');
    await seedHostedSession(gw, 's:isolated', 'Isolated Secret Title');
    await seedHostedSession(gw, 'run:job-1', 'Run Secret Title');

    const ownerOrigin = { kind: 'human' as const, principal: { id: 'local:me', labels: ['owner'] }, evidence: 'daemon' as const, via: 'local' as const };
    gw.archiveSession('s:archived', true, ownerOrigin);
    gw.hub.append('s:ended', {
      ts: Date.now(),
      level: 'summary',
      audience: 'status',
      durability: 'durable',
      body: { t: 'notice', code: 'session_ended', message: 'closed' },
    });
    (gw as unknown as { moduleSessionIsolated: Map<string, boolean> }).moduleSessionIsolated.set('s:isolated', true);

    // Adopted observed sessions (one with listener, one without)
    await seedHostedSession(gw, adoptedListening, 'Adopted Listening Secret Title');
    gw.hub.append(adoptedListening, {
      ts: Date.now(),
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      body: { t: 'session.bound', harness: 'observe-remote', nativeId: 'nat-adopted-listening', observe: { input: 'pane', where: 'box-a' } },
    });
    await seedHostedSession(gw, adoptedSilent, 'Adopted Silent Secret Title');
    gw.hub.append(adoptedSilent, {
      ts: Date.now(),
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      body: { t: 'session.bound', harness: 'observe-remote', nativeId: 'nat-adopted-silent', observe: { input: 'pane', where: 'box-a' } },
    });

    // Attach listeners: s:peer, adoptedListening, unadoptedListening, unadoptedAway
    await gw.listen.add(ownerOrigin, { target: 's:peer', channel: { via: 'queue' }, kinds: ['tell', 'ask'] });
    await gw.listen.add(ownerOrigin, { target: adoptedListening, channel: { via: 'queue' }, kinds: ['tell'] });
    await gw.listen.add(ownerOrigin, { target: unadoptedListening, channel: { via: 'queue' }, kinds: ['tell', 'timer'] });
    await gw.listen.add(ownerOrigin, { target: unadoptedAway, channel: { via: 'queue' }, kinds: ['tell'] });

    // Record hub.log state before any agents.list call
    const logSessionsBefore = new Set(gw.hub.log.sessions());
    const appendSpy = vi.spyOn(gw.hub, 'append');

    // 1. Hosted token caller (`s:caller`, listening: [])
    const { token: callerTok } = gw.sessionTokens.mint({ hostId: HOST_ID, sessionKey: 's:caller', agent: 'main', machineId: null, bid: 'b1' });
    const callerClient = await LocalClient.connect(socketPath, { token: callerTok });
    cleanups.push(() => callerClient.close());
    const hostedAns = await callerClient.agentsList();

    expect(hostedAns.truncated).toBeUndefined();
    const byKey = new Map(hostedAns.agents.map((a) => [a.session, a]));
    expect(byKey.get('s:caller')).toEqual({
      session: 's:caller',
      machine: 'local',
      harness: 'claude-code',
      cwd: shortenHome(dir),
      state: 'idle',
      listening: [],
      can: [],
      you: true,
    });
    expect(byKey.get('s:peer')).toEqual({
      session: 's:peer',
      machine: 'local',
      harness: 'claude-code',
      cwd: shortenHome(dir),
      state: 'idle',
      listening: ['ask', 'tell'],
      can: ['tell', 'ask'],
    });
    expect(byKey.get(adoptedListening)).toEqual({
      session: adoptedListening,
      machine: MACHINE_NAME,
      harness: 'claude-code',
      cwd: '/tmp/adopted-l',
      state: 'idle',
      listening: ['tell'],
      can: ['tell'],
    });
    expect(byKey.get(unadoptedListening)).toEqual({
      session: unadoptedListening,
      machine: MACHINE_NAME,
      harness: 'codex',
      cwd: '~/work/unadopted-proj',
      state: 'idle',
      listening: ['tell', 'timer'],
      can: ['tell'],
    });
    expect(byKey.get(unadoptedAway)).toEqual({
      session: unadoptedAway,
      machine: AWAY_MACHINE_NAME,
      harness: 'claude-code',
      cwd: '/tmp/away',
      state: 'away',
      listening: ['tell'],
      can: ['tell'],
    });

    // Excluded from session scope:
    expect(byKey.has('s:archived')).toBe(false);
    expect(byKey.has('s:ended')).toBe(false);
    expect(byKey.has('s:group:shared')).toBe(false);
    expect(byKey.has('s:isolated')).toBe(false);
    expect(byKey.has('run:job-1')).toBe(false);
    // Decision 68: a recorded observed session is listed like a hosted one, listener or not.
    expect(byKey.get(adoptedSilent)).toEqual({
      session: adoptedSilent,
      machine: MACHINE_NAME,
      harness: 'claude-code',
      cwd: '/tmp/adopted-s',
      state: 'idle',
      listening: [],
      can: ['tell'],
    });
    expect(byKey.has(unadoptedSilent)).toBe(false);

    // OV-8: NEVER includes titles or prompt content
    const jsonText = JSON.stringify(hostedAns);
    expect(jsonText).not.toContain('Secret Title');
    expect(jsonText).not.toContain('secret prompt content');
    for (const entry of hostedAns.agents) {
      expect(entry).not.toHaveProperty('title');
      expect(entry).not.toHaveProperty('firstLine');
    }

    // 2. Unadopted witnessed observed caller (`unadoptedSelf` with listening: [])
    const witnessedRes = await gw.handleSessionRpc(
      { as: { session: unadoptedSelf, harness: 'claude-code' } },
      'agents.list',
      {},
      { machineId: MACHINE_ID },
    );
    expect(witnessedRes.ok).toBe(true);
    const witnessedAns = (witnessedRes as { ok: true; value: { agents: typeof hostedAns.agents } }).value;
    const selfRow = witnessedAns.agents.find((a) => a.session === unadoptedSelf);
    expect(selfRow).toEqual({
      session: unadoptedSelf,
      machine: MACHINE_NAME,
      harness: 'claude-code',
      cwd: '~/work/unadopted-proj',
      state: 'running',
      listening: [],
      can: [],
      you: true,
    });
    expect(witnessedAns.agents.some((a) => a.session === 's:peer' && a.can.includes('ask'))).toBe(true);
    expect(witnessedAns.agents.some((a) => a.session === unadoptedSilent)).toBe(false);
    expect(witnessedAns.agents.find((a) => a.session === adoptedSilent)?.can).toContain('tell');

    // RF-22, RF-23: the same hand-opened caller reads what its listing lets it tell, nothing else,
    // and lists its own items; reading writes nothing to hub.log (checked below).
    const asWitness = { as: { session: unadoptedSelf, harness: 'claude-code' } };
    const witnessedRead = await gw.handleSessionRpc(asWitness, 'session.read', { target: { session: 's:peer' } }, { machineId: MACHINE_ID });
    expect(witnessedRead).toMatchObject({ ok: true, value: { mode: 'brief', target: { session: 's:peer' } } });
    expect((witnessedRead as { ok: true; value: { text: string } }).value.text).not.toContain('Peer Secret Title');
    const adoptedSilentRead = await gw.handleSessionRpc(asWitness, 'session.read', { target: { session: adoptedSilent } }, { machineId: MACHINE_ID });
    expect(adoptedSilentRead).toMatchObject({ ok: true, value: { mode: 'brief', target: { session: adoptedSilent } } });
    for (const key of [unadoptedSilent, 's:isolated', 's:group:shared']) {
      const r = await gw.handleSessionRpc(asWitness, 'session.read', { target: { session: key } }, { machineId: MACHINE_ID });
      expect(r, key).toMatchObject({ ok: false, code: 'not_allowed' });
    }
    const witnessedItems = await gw.handleSessionRpc(asWitness, 'items.list', {}, { machineId: MACHINE_ID });
    expect(witnessedItems).toMatchObject({ ok: true });
    expect(await gw.handleSessionRpc(asWitness, 'items.list', { sessionKey: 's:peer' }, { machineId: MACHINE_ID })).toMatchObject({ ok: false, code: 'forbidden' });

    // 3. Isolated and shared callers are refused `forbidden`
    const { token: isoTok } = gw.sessionTokens.mint({ hostId: HOST_ID, sessionKey: 's:isolated', agent: 'main', machineId: null, bid: 'b2' });
    const { token: sharedTok } = gw.sessionTokens.mint({ hostId: HOST_ID, sessionKey: 's:group:shared', agent: 'main', machineId: null, bid: 'b3' });
    const isoClient = await LocalClient.connect(socketPath, { token: isoTok });
    const sharedClient = await LocalClient.connect(socketPath, { token: sharedTok });
    cleanups.push(() => isoClient.close(), () => sharedClient.close());
    await expect(isoClient.agentsList()).rejects.toMatchObject({ code: 'forbidden' });
    await expect(sharedClient.agentsList()).rejects.toMatchObject({ code: 'forbidden' });

    // 4. Owner visibility (via LocalClient and `aio agents` CLI)
    const ownerClient = await LocalClient.connect(socketPath);
    cleanups.push(() => ownerClient.close());
    const ownerAns = await ownerClient.agentsList();
    const ownerKeys = new Set(ownerAns.agents.map((a) => a.session));
    expect(ownerAns.agents.find(a => a.session === 's:peer')?.activity?.tasks).toMatchObject({ running: 1, workflow: 1, subagent: 0, command: 0 });
    expect(JSON.stringify(ownerAns)).not.toMatch(/Private task text|wf-private/);
    expect(hostedAns.agents.every(a => a.activity === undefined)).toBe(true);
    expect(ownerKeys.has('s:caller')).toBe(true);
    expect(ownerKeys.has('s:peer')).toBe(true);
    expect(ownerKeys.has('s:ended')).toBe(true);
    expect(ownerKeys.has('s:group:shared')).toBe(true);
    expect(ownerKeys.has('s:isolated')).toBe(true);
    expect(ownerKeys.has('run:job-1')).toBe(true);
    expect(ownerKeys.has(adoptedSilent)).toBe(true);
    expect(ownerKeys.has(adoptedListening)).toBe(true);
    expect(ownerKeys.has(unadoptedListening)).toBe(true);
    expect(ownerKeys.has('s:archived')).toBe(false);
    expect(ownerKeys.has(unadoptedSilent)).toBe(false);
    expect(ownerAns.agents.every((a) => a.you === undefined)).toBe(true);
    expect(ownerAns.agents.find((a) => a.session === 's:ended')?.can).toEqual([]);
    expect(ownerAns.agents.find((a) => a.session === 's:group:shared')?.can).toEqual([]);
    expect(ownerAns.agents.find((a) => a.session === 's:isolated')?.can).toEqual([]);
    expect(ownerAns.agents.find((a) => a.session === 'run:job-1')?.can).toEqual([]);

    // CLI `aio agents` works cleanly for both owner and session token
    const cliOwner = await cli(['agents', '--socket', socketPath]);
    expect(cliOwner.code, cliOwner.err).toBe(0);
    expect(cliOwner.out).toContain('s:peer');
    expect(cliOwner.out).toContain('workflow=1');
    expect(cliOwner.out).not.toContain('Peer Secret Title');

    const prevPass = process.env.AIO_SESSION_PASS;
    process.env.AIO_SESSION_PASS = callerTok;
    try {
      const cliSession = await cli(['agents', '--socket', socketPath]);
      expect(cliSession.code, cliSession.err).toBe(0);
      const callerLine = cliSession.out.split('\n').find((l) => l.startsWith('s:caller\t'));
      expect(callerLine).toBeDefined();
      expect(callerLine).toMatch(/\tyou$/);
    } finally {
      if (prevPass === undefined) delete process.env.AIO_SESSION_PASS;
      else process.env.AIO_SESSION_PASS = prevPass;
    }

    // 5. ZERO hub.log writes: hub.append never called and hub.log.sessions() unchanged
    expect(appendSpy).not.toHaveBeenCalled();
    expect(new Set(gw.hub.log.sessions())).toEqual(logSessionsBefore);
    expect(gw.hub.log.sessions()).not.toContain(unadoptedSelf);
    expect(gw.hub.log.sessions()).not.toContain(unadoptedListening);
  });

  it('bounds results to AGENTS_LIST_LIMIT (200), sets truncated: true, and always retains caller you: true row #RF-21', async () => {
    const dir = tmpDir();
    const socketPath = join(dir, 'aio.sock');
    const harness = new FakeHarness(async (t) => {
      t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
    });
    const config = resolveConfig(
      {
        dataDir: dir,
        socketPath,
        harness: { use: 'claude-code' },
        agents: { main: { harness: 'claude-code', mode: 'interactive' } },
        policy: { owners: ['local:me'] },
        local: { principal: 'me', session: 'main' },
      },
      { env: {}, baseDir: dir, cwd: dir, harnessRegistry: builtinHarnesses, moduleRegistry: builtinModules },
    );
    const gw = await Gateway.start({
      config,
      harness,
      harnessRegistry: builtinHarnesses,
      moduleRegistry: builtinModules,
      logger: () => {},
    });
    cleanups.push(() => gw.stop());

    for (let i = 0; i < AGENTS_LIST_LIMIT + 5; i++) {
      await seedHostedSession(gw, `s:agent-${String(i).padStart(3, '0')}`);
    }
    // Caller key sorts lexicographically AFTER all `s:agent-000..204` rows!
    await seedHostedSession(gw, 's:zzz-caller');

    const { token: tok } = gw.sessionTokens.mint({ hostId: HOST_ID, sessionKey: 's:zzz-caller', agent: 'main', machineId: null, bid: 'b_cap' });
    const client = await LocalClient.connect(socketPath, { token: tok });
    cleanups.push(() => client.close());

    const ans = await client.agentsList();
    expect(ans.agents).toHaveLength(AGENTS_LIST_LIMIT);
    expect(ans.truncated).toBe(true);
    const youRows = ans.agents.filter((a) => a.you === true);
    expect(youRows).toHaveLength(1);
    expect(youRows[0]!.session).toBe('s:zzz-caller');
    expect(youRows[0]!.can).toEqual([]);
  });
  it('reads each session log once: a later call reads only what was written since, and still sees a non-owner write in #RF-21', async () => {
    const dir = tmpDir();
    const config = resolveConfig(
      {
        dataDir: dir,
        socketPath: join(dir, 'aio.sock'),
        harness: { use: 'claude-code' },
        agents: { main: { harness: 'claude-code', mode: 'interactive' } },
        policy: { owners: ['local:me'] },
        local: { principal: 'me', session: 'main' },
      },
      { env: {}, baseDir: dir, cwd: dir, harnessRegistry: builtinHarnesses, moduleRegistry: builtinModules },
    );
    const gw = await Gateway.start({
      config,
      harness: new FakeHarness(async () => {}),
      harnessRegistry: builtinHarnesses,
      moduleRegistry: builtinModules,
      logger: () => {},
    });
    cleanups.push(() => gw.stop());
    for (let i = 0; i < 3; i++) await seedHostedSession(gw, 's:a');
    const canOf = () => gw.agentsList().agents.find((a) => a.session === 's:a')?.can;
    expect(canOf()).toEqual(['tell', 'ask']);

    const read = vi.spyOn(gw.hub.log, 'read');
    expect(canOf()).toEqual(['tell', 'ask']);
    expect(read.mock.calls.filter(([key]) => key === 's:a')).toEqual([]);

    gw.hub.append('s:a', {
      ts: Date.now(),
      level: 'summary',
      audience: 'participants',
      durability: 'durable',
      body: {
        t: 'input.admitted',
        inputId: 'in_guest',
        mode: 'queue',
        input: {
          inputId: 'in_guest',
          origin: { kind: 'human', principal: { id: 'chat:guest', labels: [] }, evidence: 'daemon', via: 'local' },
          content: [{ type: 'text', text: 'hello' }],
          mode: 'queue',
          channelContext: {},
        },
      },
    });
    expect(canOf()).toEqual([]);
    const fromSeqs = read.mock.calls.filter(([key]) => key === 's:a').map(([, from]) => from);
    expect(fromSeqs.length).toBeGreaterThan(0);
    expect(Math.min(...fromSeqs)).toBeGreaterThan(0);
  });
});
