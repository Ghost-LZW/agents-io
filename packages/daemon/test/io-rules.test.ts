import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import type { IoRuleDraft, KernelContext, ModuleManifest, Origin, RulesAddResult, RulesListResult, RulesRemoveResult, RulesTestResult } from '@agents-io/protocol';
import { ConfigError, EMBEDDED_HARNESS, LocalClient, ModuleRegistry, resolveConfig as resolveCoreConfig } from '@agents-io/kernel';
import { builtinModules } from '../src/bundle.js';
import { cli } from './cli-helpers.js';
import { cleanups, daemon, tmp, type World } from './helpers.js';

async function connectSessionClient(w: World, sessionKey: string, agent: string): Promise<LocalClient> {
  const minted = w.gw.sessionTokens.mint({
    hostId: 'h_aaaaaaaaaaaaaaaa',
    sessionKey,
    agent,
    machineId: null,
    bid: null,
  });
  const client = await LocalClient.connect(w.config.socketPath, { token: minted.token });
  cleanups.push(() => client.close());
  return client;
}

describe('Part A: IO Rules config, IoRuleStore, wire ACLs, KernelContext.rules, and aio rules CLI', () => {
  it('config parsing validates rules[], substitutes env: vars, rejects duplicates/invalid rules, lowers legacy sections, and logs deprecation once #IR-1 #IR-5 #RQ-6 #RQ-7 #FD-1', async () => {
    const dir = tmp('aio-rules-cfg-');

    // Valid config rules + env substitution + legacy sections
    const cfg = resolveCoreConfig(
      {
        dataDir: dir,
        policy: {
          owners: ['fake:alice'],
          requests: { remindAfterMs: [30_000, 120_000], expireAfterMs: 3_600_000 },
          appointments: [
            {
              id: 'triage-low',
              delegate: { sessionKey: 'helper:main' },
              scope: { agents: ['worker'], kinds: ['question'], maxRisk: 'low' },
              timeoutMs: 60_000,
            },
          ],
        },
        agents: {
          worker: { harness: EMBEDDED_HARNESS, requests: { remindAfterMs: [] } },
          helper: { harness: EMBEDDED_HARNESS },
        },
        feed: {
          routes: [
            {
              id: 'alert-1',
              when: ['request', 'failed'],
              to: { channel: 'chat-channel', account: 'env:CHAT_ACCT', conversationId: 'env:CHAT_CONV' },
              push: 'on_reminder',
            },
          ],
        },
        rules: [
          {
            id: 'owner-chat',
            label: 'Inbox then chat channel',
            on: ['request'],
            steps: [
              { after: '0s', target: { kind: 'inbox' }, standing: 'answer' },
              {
                after: '30s',
                target: {
                  kind: 'channel',
                  channel: 'chat-channel',
                  account: 'env:CHAT_ACCT',
                  conversationId: 'env:CHAT_CONV',
                  threadId: 'env:CHAT_THREAD',
                },
                standing: 'answer',
              },
              { after: '24h', target: { kind: 'expire' } },
            ],
          },
        ],
      },
      {
        env: { CHAT_ACCT: 'acct-1', CHAT_CONV: 'conv-42', CHAT_THREAD: 'thr-7' },
        baseDir: dir,
        cwd: dir,
      },
    );

    expect(cfg.rules).toHaveLength(1);
    expect(cfg.rules![0]).toMatchObject({
      id: 'owner-chat',
      source: 'config',
      enabled: true,
    });
    expect(cfg.rules![0]!.steps[1]).toEqual({
      after: 30_000,
      target: {
        kind: 'channel',
        channel: 'chat-channel',
        account: 'acct-1',
        conversationId: 'conv-42',
        threadId: 'thr-7',
      },
      standing: 'answer',
    });
    expect(cfg.legacyRules?.map((r) => r.id)).toEqual(
      expect.arrayContaining([
        'legacy:policy:requests',
        'legacy:agent:worker:requests',
        'legacy:feed:alert-1',
        'legacy:appoint:triage-low',
      ]),
    );
    expect(cfg.legacyRuleDeprecations).toHaveLength(1);
    expect(cfg.legacyRuleDeprecations![0]).toContain('feed.routes');
    expect(cfg.legacyRuleDeprecations![0]).toContain('policy.requests');
    expect(cfg.legacyRuleDeprecations![0]).toContain('policy.appointments');
    // Does not pollute config.warnings
    expect(cfg.warnings).toBeUndefined();

    // Missing ID in config rules[] -> ConfigError
    expect(() =>
      resolveCoreConfig(
        {
          dataDir: dir,
          rules: [{ on: ['request'], steps: [{ target: { kind: 'inbox' } }] }],
        },
        { env: {}, baseDir: dir, cwd: dir },
      ),
    ).toThrow(ConfigError);

    // Duplicate ID in config rules[] -> ConfigError
    expect(() =>
      resolveCoreConfig(
        {
          dataDir: dir,
          rules: [
            { id: 'dup', on: ['request'], steps: [{ target: { kind: 'inbox' } }] },
            { id: 'dup', on: ['failed'], steps: [{ target: { kind: 'inbox' }, standing: 'observe' }] },
          ],
        },
        { env: {}, baseDir: dir, cwd: dir },
      ),
    ).toThrow(ConfigError);

    // Invalid rule (`maxRisk: 'high'` on agent answer) -> ConfigError
    expect(() =>
      resolveCoreConfig(
        {
          dataDir: dir,
          rules: [
            {
              id: 'bad-high',
              on: ['request'],
              when: { agents: ['worker'], maxRisk: 'high' },
              steps: [{ target: { kind: 'agent', sessionKey: 'helper:main' }, standing: 'answer' }],
            },
          ],
        },
        { env: {}, baseDir: dir, cwd: dir },
      ),
    ).toThrow(ConfigError);

    // Invalid rule (`minDurationMs` without 'finished') -> ConfigError
    expect(() =>
      resolveCoreConfig(
        {
          dataDir: dir,
          rules: [
            {
              id: 'bad-dur',
              on: ['failed'],
              when: { minDurationMs: 5_000 },
              steps: [{ target: { kind: 'inbox' }, standing: 'observe' }],
            },
          ],
        },
        { env: {}, baseDir: dir, cwd: dir },
      ),
    ).toThrow(ConfigError);

    // Unset env: var in rules[] throws ConfigError without double-prefixing `rules[0]:`
    let envErr: unknown;
    try {
      resolveCoreConfig(
        {
          dataDir: dir,
          rules: [
            {
              id: 'missing-env-rule',
              on: ['request'],
              steps: [
                {
                  after: '0s',
                  target: { kind: 'channel', channel: 'chat-channel', account: 'env:UNSET_RULES_ACCOUNT_VAR' },
                },
              ],
            },
          ],
        },
        { env: {}, baseDir: dir, cwd: dir },
      );
    } catch (e) {
      envErr = e;
    }
    expect(envErr).toBeInstanceOf(ConfigError);
    expect((envErr as Error).message).toContain('UNSET_RULES_ACCOUNT_VAR');
    expect((envErr as Error).message).toContain('rules[0].steps[0].target.account');
    expect((envErr as Error).message).not.toContain('rules[0]: rules[0]');

    // Gateway.start logs the legacy deprecation notice once
    const logs: Array<{ level: string; msg: string }> = [];
    const w = await daemon({
      raw: {
        feed: {
          routes: [{ id: 'r1', when: ['request'], to: { channel: 'fake', conversationId: 'c1' } }],
        },
      },
      gateway: {
        logger: (level, msg) => logs.push({ level, msg }),
      },
    });
    const depLogs = logs.filter((l) => l.level === 'warn' && l.msg.includes('deprecated config section') && l.msg.includes('feed.routes'));
    expect(depLogs).toHaveLength(1);
    await w.stop();
  });

  it('runtime rule persistence across restart, config/legacy revocation tombstones, default:* refusal, and legacy request_appointments migration #RQ-7 #TS-7', async () => {
    const dir = tmp('aio-rules-persist-');
    const raw = {
      policy: {
        owners: ['fake:alice'],
        appointments: [
          {
            id: 'legacy-apt',
            delegate: { sessionKey: 'helper:main' },
            scope: { agents: ['worker'], kinds: ['question'], maxRisk: 'low' },
            timeoutMs: 60_000,
          },
        ],
      },
      rules: [
        {
          id: 'cfg-ch',
          on: ['request'],
          steps: [{ after: '30s', target: { kind: 'channel', channel: 'fake', conversationId: 'c1' }, standing: 'answer' }],
        },
      ],
    };

    const w1 = await daemon({ dir, raw });
    const c1 = await w1.client();

    // 1) Initial list contains config rule, legacy lowered rule, and both built-in default rules
    const initial = await c1.rulesList();
    const initialIds = initial.rules.map((r) => r.id);
    expect(initialIds).toContain('cfg-ch');
    expect(initialIds).toContain('legacy:appoint:legacy-apt');
    expect(initialIds).toContain('default:request-lifecycle');
    expect(initialIds).toContain('default:notice-upstream');

    // 2) Add a runtime rule
    const added = await c1.rulesAdd({
      id: 'rt-1',
      label: 'Runtime test rule',
      priority: 10,
      on: ['request'],
      when: { agents: ['worker'] },
      steps: [{ after: '45s', target: { kind: 'channel', channel: 'fake', conversationId: 'c2' }, standing: 'answer' }],
    });
    expect(added.rule).toMatchObject({ id: 'rt-1', source: 'runtime', priority: 10, enabled: true });

    // 3) ID collision with static config rule is rejected with conflict
    await expect(
      c1.rulesAdd({
        id: 'cfg-ch',
        on: ['request'],
        steps: [{ target: { kind: 'inbox' } }],
      }),
    ).rejects.toMatchObject({ code: 'conflict' });

    // 4) Removing built-in default:* rule is forbidden (`cannot_remove_default`)
    await expect(c1.rulesRemove('default:request-lifecycle')).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(c1.rulesRemove('default:notice-upstream')).rejects.toMatchObject({
      code: 'forbidden',
    });

    // 5) Revoke config rule AND legacy rule -> durable tombstones
    const rmCfg = await c1.rulesRemove('cfg-ch');
    expect(rmCfg.removed).toBe(true);
    expect(rmCfg.rule?.revokedAt).toBeTypeOf('number');

    const rmLeg = await c1.rulesRemove('legacy:appoint:legacy-apt');
    expect(rmLeg.removed).toBe(true);
    expect(rmLeg.rule?.revokedAt).toBeTypeOf('number');

    // Even after revoking cfg-ch, adding a runtime rule with ID 'cfg-ch' still returns `conflict`
    await expect(
      c1.rulesAdd({
        id: 'cfg-ch',
        on: ['request'],
        steps: [{ target: { kind: 'inbox' } }],
      }),
    ).rejects.toMatchObject({ code: 'conflict' });

    // Also seed a legacy `request_appointments` table (as on a pre-upgrade v1 DB)
    // to verify idempotent read-migration on next boot without dropping `request_appointments` (`TS-7`).
    w1.gw.records.db.exec(`
      CREATE TABLE IF NOT EXISTS request_appointments (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        appointed_by TEXT NOT NULL,
        delegate_session_key TEXT NOT NULL,
        scope_json TEXT NOT NULL,
        timeout_ms INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        revoked_at INTEGER,
        revoked_by TEXT
      ) WITHOUT ROWID
    `);
    w1.gw.records.db
      .prepare(
        `INSERT INTO request_appointments
          (id, source, appointed_by, delegate_session_key, scope_json, timeout_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'migrated-apt',
        'runtime',
        'fake:alice',
        'helper:main',
        JSON.stringify({ agents: ['worker'], kinds: ['question'], maxRisk: 'low' }),
        45_000,
        1234,
      );

    // A rule an older version stored with `when.origin` (no longer a condition, decision 68): one that also had
    // another condition, and one that had only `origin`.
    const insertOld = w1.gw.records.db.prepare(
      `INSERT INTO io_rules (id, source, label, enabled, priority, on_json, when_json, steps_json, created_by, created_at)
       VALUES (?, 'runtime', NULL, 1, 0, '["failed"]', ?, '[{"after":0,"target":{"kind":"channel","channel":"fake","conversationId":"c-old"},"standing":"observe"}]', 'fake:alice', 1)`,
    );
    insertOld.run('old-origin-watched', '{"origin":["hosted"],"watched":true}');
    insertOld.run('old-origin-only', '{"origin":["hosted"]}');

    await w1.stop();

    // Restart daemon on the SAME dir
    const w2 = await daemon({ dir, raw });
    const c2 = await w2.client();

    // The old rows load with `origin` dropped; it has no effect: a followed terminal's failure matches like a hosted one's.
    const loaded = (await c2.rulesList()).rules;
    expect(loaded.find((r) => r.id === 'old-origin-watched')?.when).toEqual({ watched: true });
    expect(loaded.find((r) => r.id === 'old-origin-only')?.when).toBeUndefined();
    for (const sessionKey of ['observe:term-old', 'chat:old']) {
      const r = await c2.rulesTest({ event: 'failed', sessionKey, upstream: { kind: 'owner', basis: 'starter' }, isOwner: true });
      expect(r.matched.map((m) => m.ruleId)).toContain('old-origin-only');
      expect(r.plan.channelSteps.map((st) => st.ruleId)).toContain('old-origin-only');
    }

    const activeAfter = await c2.rulesList();
    const activeIds = activeAfter.rules.map((r) => r.id);
    expect(activeIds).toContain('rt-1');
    expect(activeIds).toContain('migrated-apt');
    expect(activeIds).not.toContain('cfg-ch');
    expect(activeIds).not.toContain('legacy:appoint:legacy-apt');
    expect(activeIds).toContain('default:request-lifecycle');

    // `--all` (`includeAll: true`) surfaces revoked config & legacy tombstones
    const allAfter = await c2.rulesList({ includeAll: true });
    expect(allAfter.rules.find((r) => r.id === 'cfg-ch')?.revokedAt).toBeTypeOf('number');
    expect(allAfter.rules.find((r) => r.id === 'legacy:appoint:legacy-apt')?.revokedAt).toBeTypeOf('number');

    // Legacy `request_appointments` table was NOT dropped (`TS-7`)
    const legacyTableRow = w2.gw.records.db
      .prepare('SELECT id FROM request_appointments WHERE id = ?')
      .get('migrated-apt') as { id: string } | undefined;
    expect(legacyTableRow).toEqual({ id: 'migrated-apt' });
  });

  it('enforces strict owner/host ACLs (ID-10, PB-1, PB-7, session tokens, KernelContext.rules) and non-session passOn refusal #IR-1 #ID-10 #PB-1 #PB-7 #PR-1', async () => {
    let modCtx!: KernelContext;
    let noOwnerByCtx!: KernelContext;
    const probeModule: ModuleManifest<Record<string, unknown>> = {
      id: 'rules-acl-probe',
      kind: 'feature',
      needs: ['kernel:rules'],
      config: {
        section: 'rulesProbe',
        defaultEnabled: true,
        schema: {
          ownerBy: Type.Optional(Type.Array(Type.Object({ user: Type.Optional(Type.String()) }))),
        },
        resolve: (raw) => raw as Record<string, unknown>,
      },
      setup(ctx) {
        modCtx = ctx;
        return {};
      },
    };
    const noOwnerByModule: ModuleManifest<undefined> = {
      id: 'rules-no-ownerby-probe',
      kind: 'feature',
      needs: ['kernel:rules'],
      setup(ctx) {
        noOwnerByCtx = ctx;
        return {};
      },
    };
    const registry = new ModuleRegistry([
      ...builtinModules.modules.map((m) => m.manifest),
      probeModule,
      noOwnerByModule,
    ]);

    const w = await daemon({
      raw: {
        backends: { b1: { history: true, scopes: true, overview: true } },
        rulesProbe: { ownerBy: [{ user: 'alice' }] },
      },
      moduleRegistry: registry,
    });

    // 1) Non-backend read-write host connection IS allowed and sees `'io.rules'` in hello features
    const hostConn = await w.host({ name: 'ctrl-host' });
    const hostFeatures = await hostConn.features();
    expect(hostFeatures).toContain('io.rules');
    const hostListed = await hostConn.rulesList();
    expect(hostListed.rules.some((r) => r.id === 'default:request-lifecycle')).toBe(true);
    const hostAdded = await hostConn.rulesAdd({
      id: 'host-added',
      on: ['request'],
      steps: [{ target: { kind: 'inbox' } }],
    });
    expect(hostAdded.rule.id).toBe('host-added');
    const hostTested = await hostConn.rulesTest({ event: 'request', requestKind: 'tool_approval', riskLevel: 'low' });
    expect(hostTested.plan.inbox).toBe(true);
    const hostRemoved = await hostConn.rulesRemove('host-added');
    expect(hostRemoved.removed).toBe(true);

    // 2) PB-1: Backend read-write key is REFUSED on all 4 rules.* frames
    const rwBackend = await w.backend('b1', { access: 'readwrite' });
    await expect(rwBackend.c.rulesList()).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      rwBackend.c.rulesAdd({ id: 'b-rw', on: ['request'], steps: [{ target: { kind: 'inbox' } }] }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(rwBackend.c.rulesRemove('default:request-lifecycle')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(rwBackend.c.rulesTest({ event: 'request' })).rejects.toMatchObject({ code: 'forbidden' });

    // 3) PB-7: Backend read-only key is REFUSED on all 4 rules.* frames
    const roBackend = await w.backend('b1', { access: 'read' });
    await expect(roBackend.c.rulesList()).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      roBackend.c.rulesAdd({ id: 'b-ro', on: ['request'], steps: [{ target: { kind: 'inbox' } }] }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(roBackend.c.rulesRemove('default:request-lifecycle')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(roBackend.c.rulesTest({ event: 'request' })).rejects.toMatchObject({ code: 'forbidden' });

    // 4) Session-token connection is REFUSED on all 4 rules.* frames
    await hostConn.createSession({ sessionKey: 's:worker' });
    const sessClient = await connectSessionClient(w, 's:worker', 'default');
    await expect(sessClient.rulesList()).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      sessClient.rulesAdd({ id: 'sess-r', on: ['request'], steps: [{ target: { kind: 'inbox' } }] }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(sessClient.rulesRemove('default:request-lifecycle')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(sessClient.rulesTest({ event: 'request' })).rejects.toMatchObject({ code: 'forbidden' });

    // 5) ID-10: Gateway & KernelContext.rules enforce strict owner standing
    const ownerOrigin: Origin = {
      kind: 'human',
      principal: { id: 'fake:alice', labels: ['owner'] },
      evidence: 'platform_signed',
      by: { user: 'alice' },
    };
    const guestOrigin: Origin = {
      kind: 'human',
      principal: { id: 'fake:guest', labels: [] },
      evidence: 'platform_signed',
      by: { user: 'guest' },
    };
    const peerOrigin: Origin = { kind: 'peer', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'platform_signed' };
    const agentOrigin: Origin = { kind: 'agent', principal: { id: 'agent:worker', labels: [] }, evidence: 'device_only' };

    expect(w.gw.rulesList(guestOrigin)).toMatchObject({ ok: false, code: 'forbidden' });
    expect(w.gw.rulesList(peerOrigin)).toMatchObject({ ok: false, code: 'forbidden' });
    expect(w.gw.rulesList(agentOrigin)).toMatchObject({ ok: false, code: 'forbidden' });

    // Non-builtin module WITHOUT ownerBy cannot present an owner human origin (ID-10)
    await expect(noOwnerByCtx.rules!.list(ownerOrigin)).rejects.toThrow(/refused origin/);

    // Non-builtin module WITH ownerBy: owner human works, non-owner/peer/agent throws or refuses
    const modList = await modCtx.rules!.list(ownerOrigin);
    expect(modList.ok).toBe(true);
    const modAdd = await modCtx.rules!.add(ownerOrigin, {
      id: 'mod-r1',
      on: ['request'],
      steps: [{ target: { kind: 'inbox' } }],
    });
    expect(modAdd.ok).toBe(true);
    const modTest = await modCtx.rules!.test(ownerOrigin, { event: 'request', riskLevel: 'low' });
    expect(modTest.ok).toBe(true);
    const modRm = await modCtx.rules!.remove(ownerOrigin, 'mod-r1');
    expect(modRm.ok).toBe(true);

    await expect(modCtx.rules!.list(guestOrigin)).rejects.toThrow(/refused origin|owner/);
    await expect(modCtx.rules!.add(peerOrigin, { on: ['request'], steps: [{ target: { kind: 'inbox' } }] })).rejects.toThrow(
      /refused origin|owner/,
    );
    await expect(modCtx.rules!.remove(agentOrigin, 'mod-r1')).rejects.toThrow(/refused origin|owner/);
    await expect(modCtx.rules!.test(guestOrigin, { event: 'request' })).rejects.toThrow(/refused origin|owner/);

    // 6) Non-session Gateway.command rejects `passOn: true` with `bad_request`,
    //    but allows programmatic callers passing `passOn: undefined` through to lane resolution.
    const passOnRes = await w.gw.command(
      { type: 'resolve', sessionKey: 'local:main', requestId: 'req-1', passOn: true },
      ownerOrigin,
    );
    expect(passOnRes).toMatchObject({ ok: false, code: 'bad_request' });
    const passOnUndefRes = await w.gw.command(
      {
        type: 'resolve',
        sessionKey: 'local:main',
        requestId: 'req-1',
        decision: { kind: 'allow_once' },
        passOn: undefined,
      } as unknown as Parameters<typeof w.gw.command>[0],
      ownerOrigin,
    );
    expect(passOnUndefRes.ok ? '' : passOnUndefRes.message).not.toContain('passOn is only allowed');
  });

  it('validateDelegateSession refuses ineligible agent targets on rules.add (run:*, shared, isolated; a followed terminal is eligible) #RQ-6 #ID-10', async () => {
    const w = await daemon({
      raw: {
        policy: { owners: ['fake:alice'] },
        bindings: [
          {
            id: 'group-room',
            match: { channel: 'fake', conversationKind: 'group' },
            on: 'dispatch',
            session: { kind: 'fixed', key: 'group:shared-1' },
          },
        ],
      },
    });
    const c = await w.client();

    // Mark an observed terminal session via `session.bound` with `observe`
    w.gw.hub.append('obs:term-1', {
      ts: Date.now(),
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      body: {
        t: 'session.bound',
        nativeId: 'nat-obs-1',
        observe: { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript' },
      },
    });
    // Record a group/shared conversation route via inbound group message
    await w.chat.inject({
      id: 'm-grp-1',
      sender: { channelUserId: 'bob', displayName: 'Bob', evidence: 'platform_signed' },
      conversation: { id: 'grp-1', kind: 'group' },
      text: 'hello group',
      addressed: true,
    });
    // Mark isolated session in gateway's internal map
    (w.gw as unknown as { moduleSessionIsolated: Map<string, boolean> }).moduleSessionIsolated.set('mod:iso-1', true);

    const makeAgentDraft = (id: string, sessionKey: string, standing: 'answer' | 'observe'): IoRuleDraft => ({
      id,
      on: ['request'],
      when: { agents: ['default'] },
      steps: [{ after: 0, target: { kind: 'agent', sessionKey }, standing }],
    });

    // `answer` forbids run:*, shared, isolated; a followed terminal is one more session (decision 68)
    await expect(c.rulesAdd(makeAgentDraft('bad-run', 'run:task-1', 'answer'))).rejects.toMatchObject({ code: 'bad_request' });
    expect((await c.rulesAdd(makeAgentDraft('ok-obs-answer', 'obs:term-1', 'answer'))).rule.id).toBe('ok-obs-answer');
    await expect(c.rulesAdd(makeAgentDraft('bad-shared', 'group:shared-1', 'answer'))).rejects.toMatchObject({ code: 'bad_request' });
    await expect(c.rulesAdd(makeAgentDraft('bad-iso', 'mod:iso-1', 'answer'))).rejects.toMatchObject({ code: 'bad_request' });

    // `observe` forbids shared and isolated, but allows observed sessions
    await expect(c.rulesAdd(makeAgentDraft('bad-obs-shared', 'group:shared-1', 'observe'))).rejects.toMatchObject({ code: 'bad_request' });
    await expect(c.rulesAdd(makeAgentDraft('bad-obs-iso', 'mod:iso-1', 'observe'))).rejects.toMatchObject({ code: 'bad_request' });
    const okObs = await c.rulesAdd(makeAgentDraft('ok-obs-term', 'obs:term-1', 'observe'));
    expect(okObs.rule.id).toBe('ok-obs-term');

    // Valid hosted agent target succeeds for `answer`
    const okAns = await c.rulesAdd(makeAgentDraft('ok-helper', 'helper:main', 'answer'));
    expect(okAns.rule.steps[0]).toMatchObject({
      after: 0,
      target: { kind: 'agent', sessionKey: 'helper:main' },
      standing: 'answer',
      timeout: 120_000,
    });
  });

  it('CLI `aio rules` supports list, add (--file and flags), test, remove, and error exit codes #IR-1 #RQ-7 #FD-1', async () => {
    const w = await daemon();
    const sock = ['--socket', w.config.socketPath];

    // 1) `aio rules list --json` (and default subcommand `aio rules --json`)
    const list1 = await cli(['rules', 'list', '--json', ...sock]);
    expect(list1.code).toBe(0);
    const list1Json = JSON.parse(list1.out) as RulesListResult;
    expect(list1Json.rules.map((r) => r.id)).toEqual(['default:request-lifecycle', 'default:notice-upstream', 'default:machine-maintenance']);

    const listText = await cli(['rules', ...sock]);
    expect(listText.code).toBe(0);
    expect(listText.out).toContain('default:request-lifecycle');

    // 2) `aio rules add` via flags
    const addFlags = await cli([
      'rules',
      'add',
      '--id',
      'cli-ch',
      '--label',
      'CLI channel push',
      '--on',
      'request',
      '--agent',
      'worker',
      '--channel',
      'fake',
      '--conversation',
      'c-cli',
      '--after',
      '30s',
      '--json',
      ...sock,
    ]);
    expect(addFlags.code).toBe(0);
    const addFlagsJson = JSON.parse(addFlags.out) as RulesAddResult;
    expect(addFlagsJson.rule).toMatchObject({ id: 'cli-ch', source: 'runtime' });
    expect(addFlagsJson.rule.steps[0]).toMatchObject({
      after: 30_000,
      target: { kind: 'channel', channel: 'fake', conversationId: 'c-cli' },
      standing: 'answer',
    });

    // 3) `aio rules add --file <json>`
    const filePath = join(w.dir, 'rule.json');
    writeFileSync(
      filePath,
      JSON.stringify({
        id: 'file-triage',
        on: ['request'],
        when: { agents: ['worker'], maxRisk: 'low' },
        steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 'helper:main' }, standing: 'answer', timeout: '90s' }],
      }),
    );
    const addFile = await cli(['rules', 'add', '--file', filePath, '--json', ...sock]);
    expect(addFile.code).toBe(0);
    const addFileJson = JSON.parse(addFile.out) as RulesAddResult;
    expect(addFileJson.rule.id).toBe('file-triage');
    expect(addFileJson.rule.steps[0]?.timeout).toBe(90_000);

    // 4) `aio rules test` dry-run simulation (JSON and text)
    const testLow = await cli([
      'rules',
      'test',
      '--event',
      'request',
      '--session',
      'worker:1',
      '--agent',
      'worker',
      '--req-kind',
      'question',
      '--risk',
      'low',
      '--defaults',
      '--json',
      ...sock,
    ]);
    expect(testLow.code).toBe(0);
    const testLowJson = JSON.parse(testLow.out) as RulesTestResult;
    expect(testLowJson.plan.agentAnswerSteps).toHaveLength(1);
    expect(testLowJson.plan.agentAnswerSteps[0]!.ruleId).toBe('file-triage');
    expect(testLowJson.plan.channelSteps).toHaveLength(1);
    expect(testLowJson.plan.channelSteps[0]!.ruleId).toBe('cli-ch');
    expect(testLowJson.plan.defaultAnswer?.afterMs).toBe(600_000);
    expect(testLowJson.plan.expire?.afterMs).toBe(86_400_000);

    // `--secret` and `--in-terminal` flags work properly (answered in its terminal only: no expire, default or agent)
    const testSecret = await cli([
      'rules',
      'test',
      '--event',
      'request',
      '--session',
      'worker:1',
      '--agent',
      'worker',
      '--req-kind',
      'question',
      '--risk',
      'low',
      '--secret',
      '--in-terminal',
      '--json',
      ...sock,
    ]);
    expect(testSecret.code).toBe(0);
    const testSecretJson = JSON.parse(testSecret.out) as RulesTestResult;
    expect(testSecretJson.plan.agentAnswerSteps).toEqual([]);
    expect(testSecretJson.plan.expire).toBeUndefined();
    expect(testSecretJson.plan.defaultAnswer).toBeUndefined();

    // Human-readable text output for `aio rules test`
    const testText = await cli(['rules', 'test', '--event', 'request', '--agent', 'worker', ...sock]);
    expect(testText.code).toBe(0);
    expect(testText.out).toContain('matched');
    expect(testText.out).toContain('cli-ch');

    // 5) `aio rules remove` succeeds on runtime rule, returns 77 on default:*, returns 1 on unknown
    const rmOk = await cli(['rules', 'remove', 'cli-ch', '--json', ...sock]);
    expect(rmOk.code).toBe(0);
    expect((JSON.parse(rmOk.out) as RulesRemoveResult).removed).toBe(true);

    const rmDefault = await cli(['rules', 'remove', 'default:request-lifecycle', ...sock]);
    expect(rmDefault.code).toBe(77);

    const rmUnknown = await cli(['rules', 'remove', 'no-such-rule', ...sock]);
    expect(rmUnknown.code).toBe(1);

    // Invalid high-risk agent rule returns exit code 65
    const badAdd = await cli([
      'rules',
      'add',
      '--id',
      'bad-cli-high',
      '--on',
      'request',
      '--agent',
      'worker',
      '--max-risk',
      'high',
      '--delegate',
      'helper:main',
      ...sock,
    ]);
    expect(badAdd.code).toBe(65);
  });

  it('migrateLegacyAppointments enforces scope/timeout invariants, keeps an either-or scope as two ordinary rules, migrates rules older appointments wrote (decision 86), and orphaned config tombstones allow ID reuse #RQ-6 #RQ-7 #TS-7', async () => {
    const dir = tmp('aio-rules-mig-tomb-');
    const rawWithCfg = {
      policy: { owners: ['fake:alice'] },
      rules: [
        {
          id: 'ephemeral-cfg',
          on: ['request'],
          steps: [{ after: '30s', target: { kind: 'channel', channel: 'fake', conversationId: 'c1' }, standing: 'answer' }],
        },
      ],
    };

    const w1 = await daemon({ dir, raw: rawWithCfg });
    const c1 = await w1.client();

    // Revoke static config rule while it is still declared in config -> creates tombstone
    expect((await c1.rulesRemove('ephemeral-cfg')).removed).toBe(true);
    // While still declared in config, reusing its ID fails with `conflict`
    await expect(
      c1.rulesAdd({ id: 'ephemeral-cfg', on: ['request'], steps: [{ target: { kind: 'inbox' } }] }),
    ).rejects.toMatchObject({ code: 'conflict' });

    // Seed legacy `request_appointments` table & rows (as on a pre-upgrade v1 DB):
    // - 1 valid row with BOTH `sessions` AND `agents` (must preserve OR semantics after migration!)
    // - 5 invalid rows (bare "*", empty scope, timeout too small, timeout too large, run:* delegate, high maxRisk)
    w1.gw.records.db.exec(`
      CREATE TABLE IF NOT EXISTS request_appointments (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        appointed_by TEXT NOT NULL,
        delegate_session_key TEXT NOT NULL,
        scope_json TEXT NOT NULL,
        timeout_ms INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        revoked_at INTEGER,
        revoked_by TEXT
      ) WITHOUT ROWID
    `);
    const insApt = w1.gw.records.db.prepare(
      `INSERT INTO request_appointments
        (id, source, appointed_by, delegate_session_key, scope_json, timeout_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    insApt.run(
      'or-scope-apt',
      'runtime',
      'fake:alice',
      'helper:main',
      JSON.stringify({ sessions: ['worker:1'], agents: ['other-agent'], kinds: ['question'], maxRisk: 'low' }),
      60_000,
      1000,
    );
    insApt.run(
      'bad-wild-apt',
      'runtime',
      'fake:alice',
      'helper:main',
      JSON.stringify({ sessions: ['*'], kinds: ['question'], maxRisk: 'low' }),
      60_000,
      1001,
    );
    insApt.run(
      'bad-empty-scope',
      'runtime',
      'fake:alice',
      'helper:main',
      JSON.stringify({ kinds: ['question'], maxRisk: 'low' }),
      60_000,
      1002,
    );
    insApt.run(
      'bad-timeout-low',
      'runtime',
      'fake:alice',
      'helper:main',
      JSON.stringify({ agents: ['worker'], kinds: ['question'], maxRisk: 'low' }),
      1_000,
      1003,
    );
    insApt.run(
      'bad-timeout-high',
      'runtime',
      'fake:alice',
      'helper:main',
      JSON.stringify({ agents: ['worker'], kinds: ['question'], maxRisk: 'low' }),
      1_000_000,
      1004,
    );
    insApt.run(
      'bad-run-delegate',
      'runtime',
      'fake:alice',
      'run:task-9',
      JSON.stringify({ agents: ['worker'], kinds: ['question'], maxRisk: 'low' }),
      60_000,
      1005,
    );
    insApt.run(
      'bad-high-risk',
      'runtime',
      'fake:alice',
      'helper:main',
      JSON.stringify({ agents: ['worker'], kinds: ['question'], maxRisk: 'high' }),
      60_000,
      1006,
    );

    // A rule an older `appointments.add` wrote (`legacy_appointment_id` set; one scope naming sessions and agents).
    w1.gw.records.db
      .prepare(
        `INSERT INTO io_rules (id, source, label, enabled, priority, on_json, when_json, steps_json,
           created_by, created_at, expires_at, revoked_at, revoked_by, legacy_appointment_id)
         VALUES (?, 'runtime', NULL, 1, 0, ?, ?, ?, 'fake:alice', 1100, NULL, NULL, NULL, ?)`,
      )
      .run(
        'old-apt',
        JSON.stringify(['request']),
        JSON.stringify({ sessions: ['worker:2'], agents: ['old-agent'], kinds: ['question'], maxRisk: 'low' }),
        JSON.stringify([{ after: 0, target: { kind: 'agent', sessionKey: 'helper:main' }, standing: 'answer', timeout: 60_000 }]),
        'old-apt',
      );

    await w1.stop();

    // Restart daemon with `ephemeral-cfg` REMOVED from config
    const w2 = await daemon({ dir, raw: { policy: { owners: ['fake:alice'] } } });
    const c2 = await w2.client();

    const listedAll = await c2.rulesList({ includeAll: true });
    const listedIds = listedAll.rules.map((r) => r.id);
    // Valid OR-scope appointment migrated as two ordinary rules (decision 86); all 6 invalid legacy rows were skipped
    expect(listedIds).toContain('or-scope-apt');
    expect(listedIds).toContain('or-scope-apt.agents');
    expect(listedIds).not.toContain('bad-wild-apt');
    expect(listedIds).not.toContain('bad-empty-scope');
    expect(listedIds).not.toContain('bad-timeout-low');
    expect(listedIds).not.toContain('bad-timeout-high');
    expect(listedIds).not.toContain('bad-run-delegate');
    expect(listedIds).not.toContain('bad-high-risk');
    // Internal `legacyAppointmentId` is stripped from wire `IoRule`
    const migratedWire = listedAll.rules.find((r) => r.id === 'or-scope-apt') as Record<string, unknown>;
    expect(migratedWire.legacyAppointmentId).toBeUndefined();

    // The appointment's either-or scope holds as two ordinary rules (their conditions all hold):
    // the first matches when ONLY `sessionKey` matches (`agent` does NOT match `other-agent`)
    const bySession = await c2.rulesTest({
      event: 'request',
      sessionKey: 'worker:1',
      agent: 'unrelated-agent',
      requestKind: 'question',
      riskLevel: 'low',
      isOwner: true,
    });
    expect(bySession.plan.agentAnswerSteps.map((s) => s.ruleId)).toEqual(['or-scope-apt']);

    // and the second when ONLY `agent` matches (`sessionKey` does NOT match `worker:1`)
    const byAgent = await c2.rulesTest({
      event: 'request',
      sessionKey: 'other:9',
      agent: 'other-agent',
      requestKind: 'question',
      riskLevel: 'low',
      isOwner: true,
    });
    expect(byAgent.plan.agentAnswerSteps.map((s) => s.ruleId)).toEqual(['or-scope-apt.agents']);
    expect(listedAll.rules.find((r) => r.id === 'or-scope-apt')?.when).toEqual({ sessions: ['worker:1'], kinds: ['question'], maxRisk: 'low' });
    expect(listedAll.rules.find((r) => r.id === 'or-scope-apt.agents')?.when).toEqual({ agents: ['other-agent'], kinds: ['question'], maxRisk: 'low' });

    // The rule an older `appointments.add` wrote is an ordinary rule now: no appointment mark, split the same way.
    const oldRows = w2.gw.records.db
      .prepare("SELECT id, legacy_appointment_id AS legacy, when_json FROM io_rules WHERE id IN ('old-apt', 'old-apt.agents') ORDER BY id")
      .all() as Array<{ id: string; legacy: string | null; when_json: string }>;
    expect(oldRows.map((r) => [r.id, r.legacy, JSON.parse(r.when_json)])).toEqual([
      ['old-apt', null, { sessions: ['worker:2'], kinds: ['question'], maxRisk: 'low' }],
      ['old-apt.agents', null, { agents: ['old-agent'], kinds: ['question'], maxRisk: 'low' }],
    ]);
    const oldByAgent = await c2.rulesTest({
      event: 'request',
      sessionKey: 'other:9',
      agent: 'old-agent',
      requestKind: 'question',
      riskLevel: 'low',
      isOwner: true,
    });
    expect(oldByAgent.plan.agentAnswerSteps.map((s) => s.ruleId)).toEqual(['old-apt.agents']);

    // Orphaned tombstone `ephemeral-cfg` is NOT visible in `--all` AND no longer blocks `rules.add` ID reuse
    expect(listedIds).not.toContain('ephemeral-cfg');
    const reused = await c2.rulesAdd({
      id: 'ephemeral-cfg',
      on: ['request'],
      steps: [{ target: { kind: 'inbox' } }],
    });
    expect(reused.rule).toMatchObject({ id: 'ephemeral-cfg', source: 'runtime', enabled: true });
  });

  it('rules.test enriches live session context (agent, binding, isolated owner gate, pending-agent cycle, ended delegate) #IR-1 #RQ-6 #ID-10', async () => {
    const w = await daemon({
      raw: {
        policy: { owners: ['fake:alice'] },
        agents: {
          worker: { harness: 'claude-code' },
          helper: { harness: 'claude-code' },
        },
        defaultAgent: 'worker',
        bindings: [
          {
            id: 'vip-dm',
            match: { channel: 'fake', conversationKind: 'dm' },
            on: 'dispatch',
            agent: 'worker',
            session: { kind: 'fixed', key: 'worker:vip' },
          },
        ],
        rules: [
          {
            id: 'vip-binding-rule',
            on: ['request'],
            when: { bindings: ['vip-dm'], agents: ['worker'], maxRisk: 'low' },
            steps: [{ after: 0, target: { kind: 'agent', sessionKey: 'helper:ended' }, standing: 'answer' }],
          },
          {
            id: 'worker-cycle-rule',
            on: ['request'],
            priority: 10,
            when: { agents: ['worker'], maxRisk: 'low' },
            steps: [{ after: 0, target: { kind: 'agent', sessionKey: 'helper:active' }, standing: 'answer' }],
          },
        ],
      },
    });
    const c = await w.client();

    // 1) Drive an owner DM through binding `vip-dm` -> establishes live session `worker:vip` with agent `worker` & binding `vip-dm`
    await w.chat.inject({
      id: 'm-vip-1',
      sender: { channelUserId: 'alice', displayName: 'Alice', evidence: 'platform_signed' },
      conversation: { id: 'dm-alice', kind: 'dm' },
      text: 'hello worker',
      addressed: true,
    });

    // 2) Mark `helper:ended` as ended in the session index (`notice { code: 'session_ended' }`)
    await c.createSession({ sessionKey: 'helper:ended', agent: 'helper' });
    w.gw.hub.append('helper:ended', {
      ts: Date.now(),
      level: 'headline',
      audience: 'status',
      durability: 'durable',
      body: { t: 'notice', code: 'session_ended', message: 'test done' },
    });

    // 3) Insert a pending_agent wait edge `helper:active -> worker:vip` to trigger live cycle detection (`hasPendingAgentPath`)
    const now = Date.now();
    w.gw.records.db
      .prepare(
        `INSERT INTO request_wait_state
          (session_key, turn_key, request_id, state, opened_at, waiting_since, risk_level, reminder_stage, updated_at, agent_session_key)
         VALUES (?, ?, ?, 'pending_agent', ?, ?, 'low', 0, ?, ?)`,
      )
      .run('helper:active', 'turn-1', 'req-cycle-1', now, now, now, 'worker:vip');

    // Dry-run `rules.test` supplying ONLY `sessionKey: 'worker:vip'` (no `agent`, no `bindingId`, no `isOwner`)
    const liveRes = await c.rulesTest({
      event: 'request',
      sessionKey: 'worker:vip',
      requestKind: 'tool_approval',
      riskLevel: 'low',
    });
    expect(liveRes.plan.ownerEligible).toBe(true);
    expect(liveRes.notes?.some((n) => n.includes('resolved agent "worker"'))).toBe(true);
    expect(liveRes.notes?.some((n) => n.includes('resolved binding "vip-dm"'))).toBe(true);
    // Whether the host started the session is not part of a dry run (decision 68): nothing resolves or names it.
    expect(liveRes.notes?.some((n) => n.includes('origin'))).toBe(false);
    // `worker-cycle-rule` skipped due to live `hasPendingAgentPath` cycle; `vip-binding-rule` skipped due to ended delegate!
    expect(liveRes.plan.skipped.some((s) => s.ruleId === 'worker-cycle-rule' && s.code === 'delegation_cycle')).toBe(true);
    expect(liveRes.plan.skipped.some((s) => s.ruleId === 'vip-binding-rule' && s.code === 'delegate_unavailable')).toBe(true);
    expect(liveRes.plan.agentAnswerSteps).toEqual([]);
    expect(liveRes.plan.escalationNotice?.code).toBe('delegation_cycle');

    // 4) Isolated module session with no `sessionHolder` resolves `isOwner = false` -> `ownerEligible: false`
    await c.createSession({ sessionKey: 'mod:iso-live', agent: 'worker' });
    (w.gw as unknown as { moduleSessionIsolated: Map<string, boolean> }).moduleSessionIsolated.set('mod:iso-live', true);
    const isoRes = await c.rulesTest({
      event: 'request',
      sessionKey: 'mod:iso-live',
      requestKind: 'tool_approval',
      riskLevel: 'low',
    });
    expect(isoRes.plan.ownerEligible).toBe(false);
    expect(isoRes.matched).toEqual([]);
    expect(isoRes.notes?.some((n) => n.includes('isOwner=false'))).toBe(true);
  });

  it('CLI `aio rules` rejects empty numeric/string flags, missing files, duplicate test targets, preserves comma bindings, and validates offline #RQ-7', async () => {
    const w = await daemon();
    const sock = ['--socket', w.config.socketPath];
    const offlineSock = ['--socket', join(w.dir, 'nonexistent-daemon.sock')];

    // 1) Offline validation catches usage/flag errors BEFORE attempting LocalClient.connect (throws ConfigError, not DaemonUnavailable)
    await expect(cli(['rules', 'bogus-subcmd', ...offlineSock])).rejects.toThrow(ConfigError);
    await expect(cli(['rules', 'bogus-subcmd', ...offlineSock])).rejects.toThrow(/unknown rules subcommand/);

    await expect(cli(['rules', 'test', ...offlineSock])).rejects.toThrow(ConfigError);
    await expect(cli(['rules', 'test', ...offlineSock])).rejects.toThrow(/--event/);

    // 2) Empty numeric flags fail with ConfigError instead of coercing Number("") === 0
    for (const args of [
      ['rules', 'add', '--on', 'finished', '--min-duration-ms', '', '--inbox', ...offlineSock],
      ['rules', 'add', '--on', 'request', '--priority', '', '--inbox', ...offlineSock],
      ['rules', 'add', '--on', 'request', '--expires-at', '', '--inbox', ...offlineSock],
      ['rules', 'test', '--event', 'finished', '--duration-ms', '', ...offlineSock],
    ]) {
      await expect(cli(args)).rejects.toThrow(ConfigError);
    }

    // 3) Missing --file throws clean ConfigError (not raw uncaught ENOENT)
    await expect(cli(['rules', 'add', '--file', join(w.dir, 'does-not-exist.json'), ...offlineSock])).rejects.toThrow(ConfigError);
    await expect(cli(['rules', 'add', '--file', join(w.dir, 'does-not-exist.json'), ...offlineSock])).rejects.toThrow(
      /aio rules add --file: failed to read/,
    );

    // 4) Empty --id / --channel / --delegate rejected instead of silently ignored
    for (const args of [
      ['rules', 'add', '--id', '', '--on', 'request', '--inbox', ...offlineSock],
      ['rules', 'add', '--on', 'request', '--channel', '', ...offlineSock],
      ['rules', 'add', '--on', 'request', '--agent', 'worker', '--delegate', '', ...offlineSock],
    ]) {
      await expect(cli(args)).rejects.toThrow(ConfigError);
    }

    // 5) Multiple --session / --agent / --binding flags in `rules test` rejected instead of silently dropping extra values
    await expect(cli(['rules', 'test', '--event', 'request', '--session', 'a:1', '--session', 'b:2', ...offlineSock])).rejects.toThrow(
      ConfigError,
    );
    await expect(cli(['rules', 'test', '--event', 'request', '--session', 'a:1', '--session', 'b:2', ...offlineSock])).rejects.toThrow(
      /at most one value/,
    );

    // 6) Binding IDs containing commas are preserved intact in both `rules add` and `rules test`
    const addComma = await cli([
      'rules',
      'add',
      '--id',
      'comma-binding-rule',
      '--on',
      'request',
      '--binding',
      'room,alpha',
      '--channel',
      'fake',
      '--conversation',
      'c-comma',
      '--json',
      ...sock,
    ]);
    expect(addComma.code).toBe(0);
    const addedComma = JSON.parse(addComma.out) as RulesAddResult;
    expect(addedComma.rule.when?.bindings).toEqual(['room,alpha']);

    const testComma = await cli([
      'rules',
      'test',
      '--event',
      'request',
      '--binding',
      'room,alpha',
      '--req-kind',
      'tool_approval',
      '--risk',
      'low',
      '--json',
      ...sock,
    ]);
    expect(testComma.code).toBe(0);
    const testedComma = JSON.parse(testComma.out) as RulesTestResult;
    expect(testedComma.matched.some((m) => m.ruleId === 'comma-binding-rule')).toBe(true);
  });
});
