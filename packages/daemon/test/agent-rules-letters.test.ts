import { describe, expect, it } from 'vitest';
import type { RulesAddResult, RulesListResult, RulesRemoveResult, RulesTestResult, SessionTellResult } from '@agents-io/protocol';
import { LocalClient } from '@agents-io/kernel';
import { cli } from './cli-helpers.js';
import { cleanups, daemon, until, type World } from './helpers.js';

async function mintSessionToken(w: World, sessionKey: string, agent = 'default'): Promise<string> {
  return w.gw.sessionTokens.mint({
    hostId: 'h_aaaaaaaaaaaaaaaa',
    sessionKey,
    agent,
    machineId: null,
    bid: null,
  }).token;
}

async function connectSession(w: World, sessionKey: string, agent = 'default'): Promise<{ client: LocalClient; token: string }> {
  const token = await mintSessionToken(w, sessionKey, agent);
  const client = await LocalClient.connect(w.config.socketPath, { token });
  cleanups.push(() => client.close());
  return { client, token };
}

describe('agent session-scoped IO rules and letters to owner (decision 70)', () => {
  it('enforces own-session scope, owner-named channel destinations, forbidden targets/standing/expire/burst, bounds, owner visibility/removal, and session lifecycle cleanup #IR-6', async () => {
    const w = await daemon({
      raw: {
        rules: [
          {
            id: 'owner-chat',
            label: 'Owner inbox + fake channel at 30s',
            on: ['request', 'letter', 'failed'],
            steps: [
              { after: '0s', target: { kind: 'inbox' }, standing: 'answer' },
              {
                after: '30s',
                target: { kind: 'channel', channel: 'fake', account: 'default', conversationId: 'owner-dm' },
                standing: 'answer',
                burst: { maxPerWindow: 3, window: '5m' },
              },
              { after: '24h', target: { kind: 'expire' } },
            ],
          },
        ],
      },
    });

    const ownerClient = await w.client();
    const feats = await ownerClient.features();
    expect(feats).toContain('reach.rules');

    // Create two owner-owned hosted sessions via the local owner socket.
    const rA = await ownerClient.createSession({ sessionKey: 's:alpha' });
    expect(rA.sessionKey).toBe('s:alpha');
    const rB = await ownerClient.createSession({ sessionKey: 's:beta' });
    expect(rB.sessionKey).toBe('s:beta');

    const { client: alphaClient, token: alphaToken } = await connectSession(w, 's:alpha');
    const { client: betaClient } = await connectSession(w, 's:beta');

    // 1. Agent initially sees zero rules (never sees owner's `owner-chat` or `default:*`).
    expect((await alphaClient.rulesList()).rules).toEqual([]);

    // 2. Scope refusals: other session, prefix wildcard, agent, binding.
    await expect(
      alphaClient.rulesAdd({
        on: ['question'],
        when: { sessions: ['s:beta'] },
        steps: [{ target: { kind: 'inbox' } }],
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      alphaClient.rulesAdd({
        on: ['question'],
        when: { sessions: ['s:*'] },
        steps: [{ target: { kind: 'inbox' } }],
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      alphaClient.rulesAdd({
        on: ['question'],
        when: { agents: ['default'] },
        steps: [{ target: { kind: 'inbox' } }],
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      alphaClient.rulesAdd({
        on: ['question'],
        when: { bindings: ['b1'] },
        steps: [{ target: { kind: 'inbox' } }],
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });

    // Unmapped / invalid session token refused.
    await expect(
      w.gw.handleSessionRpc({ token: 'aios_h_aaaaaaaaaaaaaaaa_invalidtokenvalue00000000000000000' }, 'rules.list', {}, { machineId: null }),
    ).resolves.toMatchObject({ ok: false, code: 'unauthorized' });
    await expect(
      w.gw.handleSessionRpc({ as: { session: 'observe:m_unknown/nonexistent' } }, 'rules.list', {}, { machineId: 'm_unknown' }),
    ).resolves.toMatchObject({ ok: false, code: 'forbidden' });

    // 3. Target/standing/expire/burst/delay refusals.
    await expect(
      alphaClient.rulesAdd({
        on: ['question'],
        steps: [{ target: { kind: 'agent', sessionKey: 's:beta' }, standing: 'answer' }],
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      alphaClient.rulesAdd({
        on: ['question'],
        steps: [{ after: '10s', target: { kind: 'default_answer' } }],
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      alphaClient.rulesAdd({
        on: ['question'],
        steps: [{ after: '10s', target: { kind: 'expire' } }],
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      alphaClient.rulesAdd({
        on: ['failed'],
        steps: [{ target: { kind: 'upstream' } }],
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    // Channel not named by owner (different conversationId / different threadId / different channel) refused.
    await expect(
      alphaClient.rulesAdd({
        on: ['question'],
        steps: [{ after: '10s', target: { kind: 'channel', channel: 'fake', account: 'default', conversationId: 'stranger-chat' } }],
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      alphaClient.rulesAdd({
        on: ['question'],
        steps: [{ after: '10s', target: { kind: 'channel', channel: 'fake', account: 'default', conversationId: 'owner-dm', threadId: 'other-thread' } }],
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      alphaClient.rulesAdd({
        on: ['failed'],
        steps: [
          {
            target: { kind: 'channel', channel: 'fake', account: 'default', conversationId: 'owner-dm' },
            burst: { maxPerWindow: 50, window: '1s' },
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    // Below minimum channel delay (10s) on request events refused.
    await expect(
      alphaClient.rulesAdd({
        on: ['question'],
        steps: [{ after: '5s', target: { kind: 'channel', channel: 'fake', account: 'default', conversationId: 'owner-dm' } }],
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });

    // 4. Valid add via daemon CLI over reach (AIO_SESSION_PASS): host forces `when.sessions = ['s:alpha']`.
    const prevPass = process.env.AIO_SESSION_PASS;
    process.env.AIO_SESSION_PASS = alphaToken;
    let addedViaCli!: RulesAddResult;
    try {
      const addRes = await cli([
        'rules',
        'add',
        '--socket',
        w.config.socketPath,
        '--id',
        'q-10s',
        '--on',
        'question',
        '--channel',
        'fake',
        '--account',
        'default',
        '--conversation',
        'owner-dm',
        '--after',
        '10s',
        '--json',
      ]);
      expect(addRes.code, addRes.err).toBe(0);
      addedViaCli = JSON.parse(addRes.out) as RulesAddResult;
      expect(addedViaCli.rule.source).toBe('session');
      expect(addedViaCli.rule.createdBy).toBe('session:s:alpha');
      expect(addedViaCli.rule.when?.sessions).toEqual(['s:alpha']);
      expect(addedViaCli.rule.steps[0]).toMatchObject({
        after: 10_000,
        target: { kind: 'channel', channel: 'fake', account: 'default', conversationId: 'owner-dm' },
      });

      // Agent `rules list` sees only its own rule.
      const listRes = await cli(['rules', 'list', '--socket', w.config.socketPath, '--json']);
      expect(listRes.code).toBe(0);
      const listed = JSON.parse(listRes.out) as RulesListResult;
      expect(listed.rules.map((r) => r.id)).toEqual([addedViaCli.rule.id]);

      // Agent `rules test` sees only its own rule (never leaks owner rule IDs), refuses foreign session.
      const testRes = await cli([
        'rules',
        'test',
        '--socket',
        w.config.socketPath,
        '--event',
        'question',
        '--req-kind',
        'question',
        '--risk',
        'low',
        '--json',
      ]);
      expect(testRes.code).toBe(0);
      const tested = JSON.parse(testRes.out) as RulesTestResult;
      expect(tested.matched.map((m) => m.ruleId)).toEqual([addedViaCli.rule.id]);
      expect(tested.plan.channelSteps).toHaveLength(1);
      expect(tested.plan.channelSteps[0]!.afterMs).toBe(10_000);

      const foreignTest = await cli([
        'rules',
        'test',
        '--socket',
        w.config.socketPath,
        '--event',
        'question',
        '--session',
        's:beta',
        '--json',
      ]);
      expect(foreignTest.code).toBe(77);
    } finally {
      if (prevPass === undefined) delete process.env.AIO_SESSION_PASS;
      else process.env.AIO_SESSION_PASS = prevPass;
    }

    // 5. Isolation: beta cannot see or remove alpha's rule; alpha cannot remove owner's rule.
    expect((await betaClient.rulesList()).rules).toEqual([]);
    await expect(betaClient.rulesRemove(addedViaCli.rule.id)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(alphaClient.rulesRemove('owner-chat')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(alphaClient.rulesRemove('default:request-lifecycle')).rejects.toMatchObject({ code: 'forbidden' });

    // 6. Owner sees session rule in `aio rules list --all` with its origin (`by:session:s:alpha`)
    //    AND sees additive combination in owner `rules.test` (10s session + 30s owner + 24h expire).
    const ownerListCli = await cli(['rules', 'list', '--all', '--socket', w.config.socketPath]);
    expect(ownerListCli.code).toBe(0);
    expect(ownerListCli.out).toContain(addedViaCli.rule.id);
    expect(ownerListCli.out).toContain('\tsession\t');
    expect(ownerListCli.out).toContain('by:session:s:alpha');

    const ownerPlan = await ownerClient.rulesTest({
      event: 'question',
      sessionKey: 's:alpha',
      requestKind: 'question',
      riskLevel: 'low',
    });
    expect(ownerPlan.plan.channelSteps.map((s) => s.afterMs)).toEqual([10_000, 30_000]);
    expect(ownerPlan.plan.expire?.afterMs).toBe(86_400_000);

    // 7. Bounded count: 5 active rules per session allowed, 6th refused (`limit`).
    for (let i = 2; i <= 5; i++) {
      const added = await alphaClient.rulesAdd({
        id: `r-${i}`,
        on: ['question'],
        steps: [{ target: { kind: 'inbox' } }],
      });
      expect(added.rule.source).toBe('session');
    }
    await expect(
      alphaClient.rulesAdd({
        id: 'r-6',
        on: ['question'],
        steps: [{ target: { kind: 'inbox' } }],
      }),
    ).rejects.toMatchObject({ code: 'limit' });

    // 8. Owner can remove a session rule directly, and reusing that revoked explicit ID is refused (`conflict`).
    const ownerRem: RulesRemoveResult = await ownerClient.rulesRemove(addedViaCli.rule.id);
    expect(ownerRem.removed).toBe(true);
    expect((await alphaClient.rulesList()).rules.some((r) => r.id === addedViaCli.rule.id)).toBe(false);
    await expect(
      alphaClient.rulesAdd({
        id: 'q-10s',
        on: ['question'],
        steps: [{ target: { kind: 'inbox' } }],
      }),
    ).rejects.toMatchObject({ code: 'conflict' });

    // 8b. Trimmed channel fields are stored normalized so runtime/test matching succeeds cleanly.
    const trimmedAdd = await alphaClient.rulesAdd({
      id: 'q-trimmed',
      on: ['question'],
      steps: [{ after: '10s', target: { kind: 'channel', channel: 'fake', account: ' default ', conversationId: ' owner-dm ' } }],
    });
    expect(trimmedAdd.rule.steps[0]?.target).toEqual({
      kind: 'channel',
      channel: 'fake',
      account: 'default',
      conversationId: 'owner-dm',
    });
    const trimmedTest = await alphaClient.rulesTest({ event: 'question', requestKind: 'question', riskLevel: 'low' });
    expect(trimmedTest.plan.channelSteps.some((s) => s.ruleId === trimmedAdd.rule.id)).toBe(true);

    // 9. Rules end automatically when the session is archived.
    const archRes = await ownerClient.archive('s:alpha', true);
    expect(archRes.archived).toBe(true);
    const ownerAllAfterArch = await ownerClient.rulesList({ includeAll: true });
    const alphaRulesAfterArch = ownerAllAfterArch.rules.filter((r) => r.createdBy === 'session:s:alpha');
    expect(alphaRulesAfterArch.length).toBeGreaterThanOrEqual(5);
    expect(alphaRulesAfterArch.every((r) => r.revokedAt !== undefined && !r.enabled)).toBe(true);

    // 10. Rules also end automatically when a session ends (`session_ended`).
    const betaRule = await betaClient.rulesAdd({
      id: 'b-q',
      on: ['question'],
      steps: [{ target: { kind: 'inbox' } }],
    });
    expect(betaRule.rule.source).toBe('session');
    w.gw.hub.append('s:beta', {
      ts: Date.now(),
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      visibility: 'operators',
      body: { t: 'notice', code: 'session_ended', message: 'closed' },
    });
    const betaAfterEnd = (await ownerClient.rulesList({ includeAll: true })).rules.find((r) => r.id === betaRule.rule.id);
    expect(betaAfterEnd?.revokedAt).toBeTypeOf('number');
    expect(betaAfterEnd?.enabled).toBe(false);
  });

  it('delivers agent letters via aio tell owner through owner rules with burst folding, enforces 200-char cap and tell rate/loop limits, and refuses non-owner-upstream sessions #IR-7 #WN-9', async () => {
    const w = await daemon({
      raw: {
        rules: [
          {
            id: 'owner-letters',
            on: ['letter'],
            steps: [
              { after: '0s', target: { kind: 'inbox' }, standing: 'observe' },
              {
                after: '0s',
                target: { kind: 'channel', channel: 'fake', account: 'default', conversationId: 'owner-dm' },
                standing: 'observe',
                burst: { maxPerWindow: 3, window: '5m' },
              },
            ],
          },
        ],
      },
    });

    const ownerClient = await w.client();
    await ownerClient.createSession({ sessionKey: 's:writer' });
    const { client: writerClient } = await connectSession(w, 's:writer');

    // 1. Valid letter to owner: wait-free notice in owner's inbox + delivered to owner's channel by owner rules.
    const sent: SessionTellResult = await writerClient.tell({
      target: 'owner',
      line: 'Release checklist complete; see /tmp/report.txt',
      clientId: 'cid-1',
    });
    expect(sent.delivery).toBe('delivered');

    await until(() => w.chat.sent.some((m) => m.route.conversationId === 'owner-dm' && m.msg.text.includes('Release checklist complete')));
    const unread = await ownerClient.noticesRead({});
    expect(unread.notices.some((n) => n.wait === null && n.block.event === 'notice' && n.block.code === 'tell' && n.block.text.includes('Release checklist complete'))).toBe(true);

    // 2. Idempotent clientId retry succeeds without sending a duplicate or burning rate quota.
    const retry = await writerClient.tell({
      target: 'owner',
      line: 'Release checklist complete; see /tmp/report.txt',
      clientId: 'cid-1',
    });
    expect(retry).toEqual(sent);

    // 3. Caps: >200 chars refused, body refused, empty refused.
    await expect(
      writerClient.tell({ target: 'owner', line: 'x'.repeat(201) }),
    ).rejects.toMatchObject({ code: 'bad_request' });
    await expect(
      writerClient.tell({ target: 'owner', line: 'short summary', body: 'long body not allowed from agent' }),
    ).rejects.toMatchObject({ code: 'bad_request' });
    await expect(
      writerClient.tell({ target: 'owner', line: '   \n\t  ' }),
    ).rejects.toMatchObject({ code: 'bad_request' });

    // 4. Loop guard (`hop > 8`) refused, and per-minute rate limit (`6/min`) + burst folding (3/5m) enforced.
    await expect(
      writerClient.tell({ target: 'owner', line: 'hopped too far', hop: 9 }),
    ).rejects.toMatchObject({ code: 'loop_guard' });

    // Already sent 1 letter above; send 5 more to reach 6/min cap.
    for (let i = 2; i <= 6; i++) {
      const r = await writerClient.tell({ target: 'owner', line: `letter #${i}` });
      expect(r.delivery).toBe('delivered');
    }
    // 7th within a minute is refused `rate_limited`.
    await expect(
      writerClient.tell({ target: 'owner', line: 'letter #7' }),
    ).rejects.toMatchObject({ code: 'rate_limited' });

    // Burst folding: 6 letters delivered to inbox, but channel only sent 3 immediately (rest folded).
    await until(() => w.chat.sent.filter((m) => m.route.conversationId === 'owner-dm').length >= 3);
    expect(w.chat.sent.filter((m) => m.route.conversationId === 'owner-dm').length).toBe(3);

    // 5. Refusal cases for non-owner upstream:
    // (a) Agent-dispatched child session (`upstream.kind === 'agent'`) is refused,
    //     even after >20 `kind: 'request'` dispatches target it (no limit-truncation bypass).
    await ownerClient.createSession({ sessionKey: 's:parent' });
    await ownerClient.createSession({ sessionKey: 's:child', dispatchedBy: 's:parent' });
    for (let i = 0; i < 22; i++) {
      w.gw.dispatches.record({
        kind: 'request',
        by: { sessionKey: 's:parent' },
        target: { sessionKey: 's:child', label: `ask-${i}` },
        waiter: { session: 's:parent' },
      });
    }
    const { client: childClient } = await connectSession(w, 's:child');
    await expect(
      childClient.tell({ target: 'owner', line: 'bypassing my parent' }),
    ).rejects.toMatchObject({ code: 'forbidden' });

    // (a2) Task run sessions (`run:*`) are refused on both `tell owner` and `rules.*`.
    const runOrigin = {
      kind: 'agent' as const,
      principal: { id: 'agent:default', labels: [] },
      evidence: 'device_only' as const,
      by: { session: 'run:job-1' },
      via: 'agent:run:job-1',
      adapter: 'reach',
    };
    const runTell = await w.gw.listen.tell(runOrigin, { target: 'owner', line: 'from task run' });
    expect(runTell).toMatchObject({ ok: false, code: 'forbidden' });
    const runToken = await mintSessionToken(w, 'run:job-1');
    const runRpc = await w.gw.handleSessionRpc(runToken, 'rules.add', { rule: { on: ['question'], steps: [{ target: { kind: 'inbox' } }] } }, { machineId: null });
    expect(runRpc.ok).toBe(false);

    // (b) Stranger turn (`principal: null`, `external: true`, `profile: 'restricted'`) is refused.
    await ownerClient.createSession({ sessionKey: 's:stranger' });
    await w.gw.command(
      {
        type: 'input',
        sessionKey: 's:stranger',
        input: { inputId: 'in-stranger-1', content: [{ type: 'text', text: 'hi from stranger' }] },
        mode: 'queue',
      },
      {
        kind: 'human',
        principal: null,
        evidence: 'platform_signed',
        via: 'fake:default:stranger-dm',
        adapter: 'fake',
      },
    );
    await until(() => w.gw.hub.snapshot('s:stranger').state === 'idle');
    const { client: strangerSessClient } = await connectSession(w, 's:stranger');
    await expect(
      strangerSessClient.tell({ target: 'owner', line: 'letter from stranger/restricted session' }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      strangerSessClient.rulesAdd({ on: ['question'], steps: [{ target: { kind: 'inbox' } }] }),
    ).rejects.toMatchObject({ code: 'forbidden' });

    // (c) Guest principal (`labels: ['guest']`, non-owner) is refused.
    await ownerClient.createSession({ sessionKey: 's:guest' });
    await w.gw.command(
      {
        type: 'input',
        sessionKey: 's:guest',
        input: { inputId: 'in-guest-1', content: [{ type: 'text', text: 'hi from guest' }] },
        mode: 'queue',
      },
      {
        kind: 'human',
        principal: { id: 'fake:guest-carol', labels: ['guest'] },
        evidence: 'platform_signed',
        via: 'fake:default:guest-carol-dm',
        adapter: 'fake',
      },
    );
    await until(() => w.gw.hub.snapshot('s:guest').state === 'idle');
    const { client: guestSessClient } = await connectSession(w, 's:guest');
    await expect(
      guestSessClient.tell({ target: 'owner', line: 'letter from guest session' }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      guestSessClient.rulesAdd({ on: ['question'], steps: [{ target: { kind: 'inbox' } }] }),
    ).rejects.toMatchObject({ code: 'forbidden' });

    // (d) Owner session running a restricted turn (`profile: 'restricted'`) is refused.
    await ownerClient.createSession({ sessionKey: 's:restricted-turn' });
    const restrictedInput = await ownerClient.input('s:restricted-turn', 'run owner');
    expect(restrictedInput.inputId).toBeTruthy();
    await until(() => w.gw.hub.snapshot('s:restricted-turn').state === 'idle');
    await w.gw.command(
      {
        type: 'input',
        sessionKey: 's:restricted-turn',
        input: { inputId: 'in-guest-on-owner-sess', content: [{ type: 'text', text: 'guest turn' }] },
        mode: 'queue',
      },
      {
        kind: 'human',
        principal: { id: 'fake:guest-carol', labels: ['guest'] },
        evidence: 'platform_signed',
        via: 'fake:default:guest-carol-dm',
        adapter: 'fake',
      },
    );
    await until(() => w.gw.hub.snapshot('s:restricted-turn').state === 'idle');
    const { client: restrictedClient } = await connectSession(w, 's:restricted-turn');
    await expect(
      restrictedClient.tell({ target: 'owner', line: 'letter from restricted turn' }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    // Even after a subsequent owner turn runs on that session, durable log taint still blocks untrusted escalation.
    await ownerClient.input('s:restricted-turn', 'later owner turn');
    await until(() => w.gw.hub.snapshot('s:restricted-turn').state === 'idle');
    await expect(
      restrictedClient.tell({ target: 'owner', line: 'letter after tainted turn' }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      restrictedClient.rulesAdd({ on: ['question'], steps: [{ target: { kind: 'inbox' } }] }),
    ).rejects.toMatchObject({ code: 'forbidden' });

    // (e) Isolated session refused.
    await ownerClient.createSession({ sessionKey: 's:isolated' });
    w.gw.setSessionIsolatedPosture('s:isolated', true);
    const { client: isoClient } = await connectSession(w, 's:isolated');
    await expect(
      isoClient.tell({ target: 'owner', line: 'from isolated' }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      isoClient.rulesAdd({ on: ['question'], steps: [{ target: { kind: 'inbox' } }] }),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('a letter can carry a kind: a problem reaches the owner as a problem, rules match it by when.kinds, items.list filters by it #IR-7', async () => {
    const w = await daemon({
      raw: {
        rules: [
          {
            id: 'letters',
            on: ['letter'],
            steps: [
              { after: '0s', target: { kind: 'inbox' }, standing: 'observe' },
              { after: '0s', target: { kind: 'channel', channel: 'fake', account: 'default', conversationId: 'letters-dm' }, standing: 'observe' },
            ],
          },
          {
            id: 'problems',
            on: ['letter'],
            when: { kinds: ['problem'] },
            steps: [{ after: '0s', target: { kind: 'channel', channel: 'fake', account: 'default', conversationId: 'problems-dm' }, standing: 'observe' }],
          },
        ],
      },
    });
    const ownerClient = await w.client();
    await ownerClient.createSession({ sessionKey: 's:writer' });
    await ownerClient.createSession({ sessionKey: 's:other' });
    const { client: writerClient } = await connectSession(w, 's:writer');

    const plain = await writerClient.tell({ target: 'owner', line: 'Nightly build is green' });
    expect(plain.delivery).toBe('delivered');
    const problem = await writerClient.tell({ target: 'owner', line: 'The deploy key in ~/.ssh is refused by the mirror', kind: 'problem' });
    expect(problem.delivery).toBe('delivered');

    // The rule naming the kind takes only the problem; the rule naming none takes both letters. The channel says "Problem:".
    await until(() => w.chat.sent.some((m) => m.route.conversationId === 'problems-dm'));
    await until(() => w.chat.sent.filter((m) => m.route.conversationId === 'letters-dm').length === 2);
    const toProblems = w.chat.sent.filter((m) => m.route.conversationId === 'problems-dm');
    expect(toProblems).toHaveLength(1);
    expect(toProblems[0]!.msg.text).toContain('Problem: The deploy key in ~/.ssh is refused by the mirror');
    expect(w.chat.sent.some((m) => m.route.conversationId === 'letters-dm' && m.msg.text.includes('Problem: '))).toBe(true);
    expect(w.chat.sent.some((m) => m.route.conversationId === 'letters-dm' && m.msg.text.includes('Nightly build is green') && !m.msg.text.includes('Problem'))).toBe(true);

    // The owner's feed row carries the kind.
    const feed = await ownerClient.noticesRead({});
    const rows = feed.notices.filter((n) => n.block.event === 'notice' && n.block.code === 'tell');
    expect(rows.find((n) => n.block.event === 'notice' && n.block.text.includes('deploy key'))?.block).toMatchObject({ letterKind: 'problem' });
    expect(rows.find((n) => n.block.event === 'notice' && n.block.text.includes('Nightly'))?.block).not.toHaveProperty('letterKind');

    // items.list: every item shows the kind; `letterKind` keeps only those letters.
    const all = await ownerClient.itemsList({});
    expect(all.items.find((i) => i.summary?.includes('deploy key'))).toMatchObject({ kind: 'tell', letterKind: 'problem' });
    const problems = await ownerClient.itemsList({ letterKind: 'problem' });
    expect(problems.items.map((i) => i.summary)).toEqual(['The deploy key in ~/.ssh is refused by the mirror']);
    await expect(ownerClient.itemsList({ letterKind: 'nonsense' as 'problem' })).rejects.toMatchObject({ code: expect.stringMatching(/bad_request|invalid_frame/) });

    // A kind belongs to a letter to the owner only; an unknown kind is refused.
    await expect(writerClient.tell({ target: 's:other', line: 'not a letter', kind: 'problem' })).rejects.toMatchObject({ code: 'bad_request' });

    // A letter kind in when.kinds needs `letter` in `on`; rules.test takes the kind.
    await expect(
      ownerClient.rulesAdd({ id: 'bad-kinds', on: ['request'], when: { kinds: ['problem'] }, steps: [{ target: { kind: 'inbox' } }] }),
    ).rejects.toMatchObject({ code: 'bad_request' });
    const plainPlan = await ownerClient.rulesTest({ event: 'letter', sessionKey: 's:writer' });
    expect(plainPlan.matched.map((m) => m.ruleId)).not.toContain('problems');
    const problemPlan = await ownerClient.rulesTest({ event: 'letter', sessionKey: 's:writer', letterKind: 'problem' });
    expect(problemPlan.matched.map((m) => m.ruleId)).toEqual(expect.arrayContaining(['letters', 'problems']));
  });

  it('enforces tenant isolation (TN-1): a session in Tenant A sees only Tenant A owner channel destinations and its letters reach only Tenant A owner #IR-6 #IR-7 #TN-1', async () => {
    const tenantA = await daemon({
      raw: {
        rules: [
          {
            id: 'a-chat',
            on: ['request', 'letter'],
            steps: [
              { after: '0s', target: { kind: 'inbox' } },
              { after: '30s', target: { kind: 'channel', channel: 'fake', account: 'default', conversationId: 'tenant-a-dm' } },
            ],
          },
        ],
      },
    });
    const tenantB = await daemon({
      raw: {
        rules: [
          {
            id: 'b-chat',
            on: ['request', 'letter'],
            steps: [
              { after: '0s', target: { kind: 'inbox' } },
              { after: '30s', target: { kind: 'channel', channel: 'fake', account: 'default', conversationId: 'tenant-b-dm' } },
            ],
          },
        ],
      },
    });

    const ownerA = await tenantA.client();
    const ownerB = await tenantB.client();
    await ownerA.createSession({ sessionKey: 's:a-worker' });
    const { client: sessA } = await connectSession(tenantA, 's:a-worker');

    // Tenant A session can target Tenant A's owner channel destination, NOT Tenant B's.
    const okA = await sessA.rulesAdd({
      on: ['question'],
      steps: [{ after: '10s', target: { kind: 'channel', channel: 'fake', account: 'default', conversationId: 'tenant-a-dm' } }],
    });
    expect(okA.rule.source).toBe('session');

    await expect(
      sessA.rulesAdd({
        on: ['question'],
        steps: [{ after: '10s', target: { kind: 'channel', channel: 'fake', account: 'default', conversationId: 'tenant-b-dm' } }],
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });

    // Tenant A letter lands only in Tenant A's owner feed, never Tenant B's.
    const toldA = await sessA.tell({ target: 'owner', line: 'tenant A status update' });
    expect(toldA.delivery).toBe('delivered');
    const aNotices = await ownerA.noticesRead({});
    const bNotices = await ownerB.noticesRead({});
    expect(aNotices.notices.some((n) => n.block.event === 'notice' && n.block.text.includes('tenant A status update'))).toBe(true);
    expect(bNotices.notices.some((n) => n.block.event === 'notice' && n.block.text.includes('tenant A status update'))).toBe(false);
  });
});
