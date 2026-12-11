import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { ObserveDeclaration, SessionEvent, SessionInfo } from '@agents-io/protocol';
import { ConfigError, ModuleRegistry, resolveConfig } from '@agents-io/kernel';
import { SchemaIncompatibleError, SqliteSessionLog } from '@agents-io/session';
import { builtinModules } from '../src/bundle.js';
import { sessionLine } from '../src/cli.js';
import { daemon, tmp, until } from './helpers.js';

const baseRaw = (extra: Record<string, unknown> = {}) => ({
  harnesses: { cc: { use: 'claude-code', run: { model: 'default-model' } } },
  agents: {
    coder: { harness: 'cc' },
    reviewer: { harness: 'cc' },
  },
  defaultHarness: 'cc',
  defaultAgent: 'coder',
  topicTitles: { enabled: false },
  ...extra,
});

function seedRawEvent(db: DatabaseSync, sessionKey: string, seq: number, ev: Partial<SessionEvent>): void {
  const full: SessionEvent = {
    v: 1,
    sessionKey,
    seq,
    ts: Date.now(),
    harness: 'cc',
    generation: 1,
    level: 'primary',
    audience: 'status',
    durability: 'durable',
    body: { t: 'notice', code: 'other', message: 'seed' },
    ...ev,
  };
  db.prepare('INSERT INTO events (session_key, seq, json) VALUES (?, ?, ?)').run(
    sessionKey,
    seq,
    JSON.stringify(full),
  );
}

describe('boot resilience, driven-vs-observed classification, and pin repair', () => {
  it('starts cleanly with one unrestorable item of each stored kind and surfaces non-live sessions with reason #RS-10', async () => {
    const dir = tmp();
    const logs: Array<{ level: string; msg: string }> = [];

    // 1. Seed a real database with one healthy session + one bad stored item of every startup restore kind.
    const w1 = await daemon({
      dir,
      raw: baseRaw({
        agents: {
          coder: { harness: 'cc' },
          gone: { harness: 'cc' },
        },
      }),
    });

    // Healthy session that must keep working after restart.
    w1.gw.records.setAgent('coder:healthy', 'coder');
    w1.gw.hub.append('coder:healthy', {
      ts: Date.now(),
      harness: 'cc',
      generation: 1,
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      body: { t: 'session.placed', agent: 'coder', machine: 'local', kind: 'claude-code', instance: 'cc' },
    });

    // (a) Unrestorable pane session: placed on remote pane with removed agent `gone`.
    const badPaneKey = 'gone:pane-removed';
    w1.gw.records.setAgent(badPaneKey, 'gone');
    w1.gw.records.setFlag(
      `place:${badPaneKey}`,
      JSON.stringify({ machine: 'box-a', instance: '@box-a/claude', kind: 'claude-code', pane: { label: 'Bad Pane' } }),
    );
    w1.gw.hub.append(badPaneKey, {
      ts: Date.now(),
      harness: '@box-a/claude',
      generation: 1,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: {
        t: 'session.bound',
        nativeId: 'nat-pane-removed',
        observe: {
          input: 'pane',
          answers: 'screen',
          interrupt: 'keys',
          fidelity: 'transcript',
          origin: 'pane',
          where: 'herdr w1:p2',
          pane: { mux: 'herdr', server: 'default', id: 'w1:p2' },
        },
      },
    });

    // (b) Unrestorable active-turn session whose agent was removed (`adoptRunningTurns`).
    const badActiveKey = 'gone:active-turn';
    w1.gw.records.setAgent(badActiveKey, 'gone');
    w1.gw.hub.append(badActiveKey, {
      ts: Date.now(),
      harness: 'cc',
      generation: 1,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      turnId: 'turn_gone_1',
      body: { t: 'turn.started', turnId: 'turn_gone_1', inputIds: [], replyRoute: null },
    });

    // (c) Unrestorable observed session with leftover queued input (no observe module loaded).
    const badObsKey = 'observe:m_x/native-orphan-1';
    w1.gw.hub.append(badObsKey, {
      ts: Date.now(),
      harness: 'observe',
      generation: 1,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: {
        t: 'session.bound',
        nativeId: 'm_x/native-orphan-1',
        observe: { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', where: 'herdr w1:p4' },
      },
    });

    await w1.stop();

    // Inject corrupt rows directly into SQLite tables to exercise every startup restore loop.
    const dbPath = join(dir, 'log.sqlite');
    expect(existsSync(dbPath)).toBe(true);
    const db = new DatabaseSync(dbPath);
    try {
      // Corrupt watch row
      db.prepare('INSERT INTO watches (id, json) VALUES (?, ?)').run('w_corrupt', '{not-json');
      // Corrupt binding_digests row
      db.prepare('INSERT INTO binding_digests (id, json) VALUES (?, ?)').run('bd_corrupt', '{not-json');
      // Corrupt wait row
      db.prepare('INSERT INTO waits (id, child, json) VALUES (?, ?, ?)').run('wt_corrupt', 'coder:healthy', '{not-json');
      // Corrupt schedule row (due immediately)
      db.prepare('INSERT INTO schedules (id, def, next_at, last_fired_at) VALUES (?, ?, ?, ?)').run(
        'sc_corrupt',
        '{not-json',
        Date.now() - 1000,
        null,
      );
      // Corrupt in-flight outbox row
      db.prepare('INSERT INTO daemon_outbox_inflight (operation_id, at, json) VALUES (?, ?, ?)').run(
        'op_corrupt',
        Date.now() - 1000,
        '{not-json',
      );
      // Corrupt deferred host queue row
      db.prepare('INSERT INTO host_deferred (target, at, json) VALUES (?, ?, ?)').run('backend:b1', Date.now() - 1000, '{not-json');
      // Corrupt persisted host router table
      db.prepare("INSERT OR REPLACE INTO router_tables (source, put_at, json) VALUES ('host', ?, ?)").run(Date.now(), '{not-json');
      // Corrupt expired listener row (`kinds_json` invalid)
      db.prepare(
        `INSERT INTO listeners (id, target, made_by, kinds_json, channel_json, state, created_at, expires_at, stopped_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?, ?, NULL)`,
      ).run('ls_corrupt', 'coder:healthy', 'cli', '{not-json', '{}', Date.now() - 5000, Date.now() - 1000);
      // Corrupt stale session_heads row (snapshot_json invalid and behind head_seq)
      db.prepare(
        `INSERT INTO session_heads (session_key, head_seq, snapshot_seq, snapshot_json, has_active_turn, has_pending_requests, has_queued_inputs, has_checked, checked_seq, lane_ctx_seq, lane_ctx_json, updated_at)
         VALUES (?, 2, 1, '{not-json', 0, 0, 0, 0, 0, 1, '{}', ?)`,
      ).run('corrupt:head-session', Date.now());
      // Corrupt ACTIVE session_heads row (`has_active_turn = 1` + invalid snapshot_json) so `v4ActiveSessions()` sees it.
      db.prepare(
        `INSERT INTO session_heads (session_key, head_seq, snapshot_seq, snapshot_json, has_active_turn, has_pending_requests, has_queued_inputs, has_checked, checked_seq, lane_ctx_seq, lane_ctx_json, updated_at)
         VALUES (?, 1, 1, '{not-json', 1, 0, 0, 0, 0, 1, '{}', ?)`,
      ).run('corrupt:active-head', Date.now());
      // Corrupt raw event row on an interactive session so `sessionInfoQuery()` must handle it without throwing.
      db.prepare('INSERT INTO events (session_key, seq, json) VALUES (?, ?, ?)').run(
        'corrupt:log-session',
        1,
        '{not-json',
      );
      // Corrupt event row on a dangling run: session
      seedRawEvent(db, 'run:corrupt-run', 1, {
        harness: 'cc',
        body: { t: 'turn.started', turnId: 'rt_1', inputIds: [], replyRoute: null },
      });
      db.prepare('INSERT INTO events (session_key, seq, json) VALUES (?, ?, ?)').run(
        'run:corrupt-run',
        2,
        '{not-json',
      );
    } finally {
      db.close();
    }

    // 2. Restart with agent `gone` removed: Gateway.start() MUST succeed and report every unrestorable item!
    const w2 = await daemon({
      dir,
      raw: baseRaw(),
      gateway: { logger: (level, msg) => logs.push({ level, msg }) },
    });

    // Wait a tick for detached reopenPaneSessions to finish recording failure.
    await until(() => w2.gw.sessions().find((s) => s.sessionKey === badPaneKey)?.resolvedState?.phase === 'failed', 5_000);

    const sessions = w2.gw.sessions();
    const badPane = sessions.find((s) => s.sessionKey === badPaneKey)!;
    expect(badPane.live).toBe(false);
    expect(badPane.state).toBe('error');
    expect(badPane.resolvedState).toMatchObject({
      phase: 'failed',
      reason: 'agent_unavailable',
      detail: expect.stringContaining('gone'),
    });
    expect(sessionLine(badPane)).toContain('not live (agent_unavailable:');

    const badActive = sessions.find((s) => s.sessionKey === badActiveKey)!;
    expect(badActive.live).toBe(false);
    expect(badActive.state).toBe('error');
    expect(badActive.resolvedState).toMatchObject({
      phase: 'failed',
      reason: 'agent_unavailable',
    });

    // session.info agrees on resolvedState for unrestorable and corrupt-log sessions.
    const c = await w2.client();
    const infoAns = await c.sessionInfo({ sessionKey: badPaneKey });
    expect(infoAns.resolvedState).toMatchObject({
      phase: 'failed',
      reason: 'agent_unavailable',
      detail: expect.stringContaining('gone'),
    });
    const corruptInfo = await c.sessionInfo({ sessionKey: 'corrupt:log-session' });
    expect(corruptInfo.resolvedState).toMatchObject({
      phase: 'failed',
      reason: 'restore_failed',
      detail: expect.stringContaining('JSON'),
    });

    // Warnings logged for each unrestorable stored kind.
    const warnText = logs.filter((l) => l.level === 'warn').map((l) => l.msg).join('\n');
    expect(warnText).toContain('w_corrupt');
    expect(warnText).toContain('bd_corrupt');
    expect(warnText).toContain('wt_corrupt');
    expect(warnText).toContain('op_corrupt');
    expect(warnText).toContain('persisted host table');
    expect(warnText).toContain('ls_corrupt');
    expect(warnText).toContain('corrupt:head-session');
    expect(warnText).toContain('corrupt:active-head');
    expect(warnText).toContain('sc_corrupt');
    expect(warnText).toContain(badPaneKey);
    expect(warnText).toContain(badActiveKey);

    // Healthy session still runs turns normally!
    const turn = await c.input('coder:healthy', 'hello after damaged boot');
    expect(turn.inputId).toBeTruthy();
    await until(() => w2.gw.hub.log.read('coder:healthy', 0).some((e) => e.body.t === 'turn.completed'));
    await c.close();
    await w2.stop();
  });

  it('keeps fatal-on-purpose startup checks fatal: invalid config and schema newer than code #RS-10', () => {
    // 1. Invalid config stays fatal (`ConfigError`).
    expect(() => resolveConfig({ harnesses: { bad: { use: 'nonexistent-kind' } } } as never, '/tmp')).toThrow(ConfigError);

    // 2. Schema newer than code stays fatal (`SchemaIncompatibleError`).
    const dir = tmp();
    const dbPath = join(dir, 'newer.sqlite');
    const seed = new SqliteSessionLog({ path: dbPath });
    seed.db.prepare('UPDATE aio_schema_meta SET schema_version = 99, min_reader_version = 99 WHERE id = 1').run();
    seed.close();
    expect(() => new SqliteSessionLog({ path: dbPath })).toThrow(SchemaIncompatibleError);
  });

  it('driven pane session with hand-resumed observe_json stays host-driven, preserves pin, repairs deleted pin idempotently, and handles unknown pin honestly #RS-10 #PL-9', async () => {
    const dir = tmp();
    const handObserve: ObserveDeclaration = {
      input: 'pane',
      answers: 'screen',
      interrupt: 'keys',
      fidelity: 'transcript',
      where: 'herdr w2:p9',
      pane: { mux: 'herdr', server: 'default', id: 'w2:p9' },
      note: "messages are typed into herdr w2:p9 (running without agents-io's settings: model, environment)",
    };

    // 1. Seed three sessions:
    //    (a) driven session with intact pin + hand-resumed observe_json without origin
    //    (b) driven session whose pin was deleted (simulating damage from an earlier release) + session.placed { agent: 'reviewer' }
    //    (c) driven session whose pin was deleted AND no placement agent exists anywhere
    //    (d) pure observe:* session with stale configured-agent pin (must still be healed!)
    const keyIntact = 'mod:hub:driven-intact';
    const keyDamaged = 'mod:hub:driven-damaged';
    const keyUnknown = 'mod:hub:driven-unknown';
    const keyObserve = 'observe:m_1/native-obs-1';

    const w1 = await daemon({ dir, raw: baseRaw() });

    for (const [k, agent] of [
      [keyIntact, 'reviewer'],
      [keyDamaged, 'reviewer'],
    ] as const) {
      w1.gw.records.setAgent(k, agent);
      w1.gw.records.setFlag(
        `place:${k}`,
        JSON.stringify({ machine: 'box-a', instance: '@box-a/claude', kind: 'claude-code', pane: { label: 'Driven' } }),
      );
      w1.gw.hub.append(k, {
        ts: Date.now(),
        harness: '@box-a/claude',
        generation: 1,
        level: 'detail',
        audience: 'status',
        durability: 'durable',
        body: { t: 'session.placed', agent, machine: 'box-a', kind: 'claude-code', instance: '@box-a/claude' },
      });
      w1.gw.hub.append(k, {
        ts: Date.now(),
        harness: '@box-a/claude',
        generation: 1,
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        body: { t: 'session.bound', nativeId: `nat-${k}`, observe: handObserve },
      });
    }

    // Damaged row: delete pin as an earlier release's healObservedAgents did.
    w1.gw.records.deleteAgent(keyDamaged);

    // Unknown-agent damaged row: has place:<key>.pane and handObserve, no pin, no session.placed.agent.
    w1.gw.records.setFlag(
      `place:${keyUnknown}`,
      JSON.stringify({ machine: 'box-a', instance: '@box-a/claude', kind: 'claude-code', pane: { label: 'Unknown' } }),
    );
    w1.gw.hub.append(keyUnknown, {
      ts: Date.now(),
      harness: '@box-a/claude',
      generation: 1,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: { t: 'session.bound', nativeId: 'nat-unknown', observe: handObserve },
    });

    // Pure observed session with stale pin: healObservedAgents must still clear it!
    w1.gw.records.setAgent(keyObserve, 'coder');
    w1.gw.hub.append(keyObserve, {
      ts: Date.now(),
      harness: 'observe',
      generation: 1,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: { t: 'session.bound', nativeId: 'm_1/native-obs-1', observe: handObserve },
    });

    await w1.stop();

    // 2. Restart #1 with ONLY task agents (no interactive defaultAgent): keyIntact & keyDamaged still repair/keep
    //    their 'reviewer' pin (now unavailable), keyUnknown has no placement agent so stays unpinned and fails closed
    //    with agent_unavailable without crashing startup, and keyObserve clears its stale pin!
    const logs1: Array<{ level: string; msg: string }> = [];
    const noInteractiveRaw = {
      harnesses: { cc: { use: 'claude-code' } },
      agents: { worker: { harness: 'cc', mode: 'task' } },
      defaultHarness: 'cc',
      topicTitles: { enabled: false },
    };
    const w2 = await daemon({
      dir,
      raw: noInteractiveRaw,
      gateway: { logger: (level, msg) => logs1.push({ level, msg }) },
    });

    await until(() => w2.gw.sessions().find((s) => s.sessionKey === keyUnknown)?.resolvedState?.phase === 'failed', 5_000);

    expect(w2.gw.records.agentOf(keyIntact)).toBe('reviewer');
    expect(w2.gw.records.agentOf(keyDamaged)).toBe('reviewer');
    expect(w2.gw.records.agentOf(keyUnknown)).toBeUndefined();
    expect(w2.gw.records.agentOf(keyObserve)).toBeUndefined();

    // Verify repair logged info for keyDamaged and warn for keyUnknown.
    expect(logs1.some((l) => l.level === 'info' && l.msg.includes(keyDamaged) && l.msg.includes('restored missing agent pin'))).toBe(true);
    expect(logs1.some((l) => l.level === 'warn' && l.msg.includes(keyUnknown) && l.msg.includes('missing its agent pin'))).toBe(true);

    // Placement: driven sessions were started by the host (even with observe_json lacking the launch marker); display only (decision 68).
    const infos = w2.gw.sessions();
    expect(infos.find((s) => s.sessionKey === keyIntact)?.placement?.startedBy).toBe('host');
    expect(infos.find((s) => s.sessionKey === keyDamaged)?.placement?.startedBy).toBe('host');
    expect(infos.find((s) => s.sessionKey === keyUnknown)?.placement?.startedBy).toBe('host');
    expect(infos.find((s) => s.sessionKey === keyUnknown)?.resolvedState).toMatchObject({ phase: 'failed', reason: 'agent_unavailable' });
    expect(infos.find((s) => s.sessionKey === keyObserve)?.placement?.startedBy).toBe('person');
    await w2.stop();

    // 3. Restart #2: repair is idempotent (no duplicate repair log for keyDamaged).
    const logs2: Array<{ level: string; msg: string }> = [];
    const w3 = await daemon({
      dir,
      raw: baseRaw(),
      gateway: { logger: (level, msg) => logs2.push({ level, msg }) },
    });
    expect(w3.gw.records.agentOf(keyDamaged)).toBe('reviewer');
    expect(logs2.some((l) => l.msg.includes(keyDamaged) && l.msg.includes('restored missing agent pin'))).toBe(false);
    await w3.stop();
  });

  it('property-style matrix: every combination of session_index optional columns, pin, place flag, and key shape starts cleanly #RS-10 #PL-9', async () => {
    const dir = tmp();
    const w1 = await daemon({
      dir,
      raw: baseRaw({
        agents: {
          coder: { harness: 'cc' },
          gone: { harness: 'cc' },
        },
      }),
    });

    const keyKinds = ['observe', 'driven', 'module'] as const;
    const paneStates = [false, true] as const;
    const observeStates = ['none', 'pane_origin', 'no_origin'] as const;
    const pinStates = ['none', 'present', 'removed'] as const;
    const placeStates = [false, true] as const;

    let idx = 0;
    const created: Array<{
      key: string;
      keyKind: (typeof keyKinds)[number];
      pane: boolean;
      obs: (typeof observeStates)[number];
      pin: (typeof pinStates)[number];
      place: boolean;
    }> = [];

    for (const keyKind of keyKinds) {
      for (const pane of paneStates) {
        for (const obs of observeStates) {
          for (const pin of pinStates) {
            for (const place of placeStates) {
              idx += 1;
              const key =
                keyKind === 'observe'
                  ? `observe:m_p/nat-${idx}`
                  : keyKind === 'driven'
                    ? `coder:mat-${idx}`
                    : `mod:hub:mat-${idx}`;
              created.push({ key, keyKind, pane, obs, pin, place });

              if (pin === 'present') w1.gw.records.setAgent(key, 'coder');
              else if (pin === 'removed') w1.gw.records.setAgent(key, 'gone');

              if (place) {
                w1.gw.records.setFlag(
                  `place:${key}`,
                  JSON.stringify({
                    machine: 'box-a',
                    instance: '@box-a/claude',
                    kind: 'claude-code',
                    ...(pane ? { pane: { label: `P${idx}` } } : {}),
                  }),
                );
              }

              const observeDecl: ObserveDeclaration | undefined =
                obs === 'none'
                  ? undefined
                  : {
                      input: 'pane',
                      answers: 'screen',
                      interrupt: 'keys',
                      fidelity: 'transcript',
                      where: `herdr w1:p${idx}`,
                      ...(obs === 'pane_origin' ? { origin: 'pane' } : {}),
                      ...(pane ? { pane: { mux: 'herdr', server: 'default', id: `w1:p${idx}` } } : {}),
                    };

              w1.gw.hub.append(key, {
                ts: Date.now(),
                harness: keyKind === 'observe' ? 'observe' : place ? '@box-a/claude' : 'cc',
                generation: 1,
                level: 'primary',
                audience: 'status',
                durability: 'durable',
                body: {
                  t: 'session.bound',
                  nativeId: keyKind === 'observe' ? `m_p/nat-${idx}` : `nat-${idx}`,
                  ...(observeDecl ? { observe: observeDecl } : {}),
                },
              });
            }
          }
        }
      }
    }

    expect(created).toHaveLength(108);
    await w1.stop();

    // Restart with agent `gone` removed and no executors module: ALL 108 rows MUST allow startup to succeed!
    const w2 = await daemon({
      dir,
      raw: baseRaw(),
      moduleRegistry: new ModuleRegistry([...builtinModules.modules]),
    });

    // Every driven/module row with a valid pin kept its pin (never deleted by healObservedAgents).
    for (const c of created) {
      if (c.keyKind !== 'observe' && c.pin === 'present') {
        expect(w2.gw.records.agentOf(c.key), `pin kept for ${c.key}`).toBe('coder');
      }
      if (c.keyKind === 'observe' && c.obs === 'no_origin' && c.pin !== 'none') {
        expect(w2.gw.records.agentOf(c.key), `stale pin cleared for ${c.key}`).toBeUndefined();
      }
    }

    // Sessions list renders cleanly for every single row without throwing.
    const listed: SessionInfo[] = w2.gw.sessions();
    expect(listed.length).toBeGreaterThanOrEqual(created.length);
    for (const s of listed) {
      expect(typeof sessionLine(s)).toBe('string');
    }
    await w2.stop();
  }, 30_000);

  it('surfaces async lane.open() startup failure in SessionInfo, session.info, and aio sessions even after lane insertion #RS-10', async () => {
    const dir = tmp();
    const key = 'coder:pane-open-fail';
    const w1 = await daemon({ dir, raw: baseRaw() });
    w1.gw.records.setAgent(key, 'coder');
    w1.gw.records.setFlag(
      `place:${key}`,
      JSON.stringify({ machine: 'box-missing', instance: '@box-missing/claude', kind: 'claude-code', pane: { label: 'Remote' } }),
    );
    w1.gw.hub.append(key, {
      ts: Date.now(),
      harness: '@box-missing/claude',
      generation: 1,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: {
        t: 'session.bound',
        nativeId: 'nat-remote-fail',
        observe: {
          origin: 'pane',
          input: 'pane',
          answers: 'screen',
          interrupt: 'keys',
          fidelity: 'transcript',
          where: 'herdr w1:p1',
          pane: { mux: 'herdr', server: 'default', id: 'w1:p1' },
        },
      },
    });
    await w1.stop();

    // Restart: `this.lane(key)` succeeds (inserting an unopened Lane into `this.lanes`), then `lane.open()` fails!
    const w2 = await daemon({ dir, raw: baseRaw() });
    await until(() => w2.gw.sessions().find((s) => s.sessionKey === key)?.resolvedState?.phase === 'failed', 5_000);

    const info = w2.gw.sessions().find((s) => s.sessionKey === key)!;
    expect(info.live).toBe(false);
    expect(info.state).toBe('error');
    expect(info.resolvedState?.phase).toBe('failed');
    expect(sessionLine(info)).toContain('not live (');

    const c = await w2.client();
    const detail = await c.sessionInfo({ sessionKey: key });
    expect(detail.resolvedState?.phase).toBe('failed');
    await c.close();
    await w2.stop();
  });
});
