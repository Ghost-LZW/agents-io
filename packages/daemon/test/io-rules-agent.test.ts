import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  type AppointedDecision,
  type BodyOf,
  type ChannelCaps,
  type ClientCommand,
  type Decision,
  type HarnessAdapter,
  type HarnessAvailability,
  type InputRecord,
  type Origin,
  type RequestOverturnResult,
} from '@agents-io/protocol';
import { LocalClient } from '@agents-io/kernel';
import { SqliteSessionLog } from '@agents-io/session';
import { FakeChannel, FakeHarness, defaultChannelCaps, type FakeTurnApi, type FakeTurnScript } from '@agents-io/testkit';
import { InstanceHarness } from '../src/defaults.js';
import { cli } from './cli-helpers.js';
import { cleanups, daemon, tmp, until, type World } from './helpers.js';
import { mcpCall, mcpTools } from './output-tools-helpers.js';

const sha256Hex = (s: string) => createHash('sha256').update(s).digest('hex');

const CARD_CAPS: ChannelCaps = {
  ...defaultChannelCaps,
  edit: true,
  buttons: true,
  approvals: 'buttons',
  defaultTier: 'card',
};

async function untilAsync<T>(get: () => Promise<T | undefined | false>, ms = 4000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await get();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 15));
  }
}

const promptTextOf = (t: FakeTurnApi): string =>
  t.inputs
    .flatMap((i) => i.content)
    .map((c) => (c.type === 'text' ? c.text : ''))
    .join('\n');

const sessionKeyOf = (t: FakeTurnApi): string => t.inputs[0]!.replyRoute.conversationId;

/** Connect a real Unix-socket `LocalClient` authenticated as a session token for `sessionKey`. */
async function connectSessionClient(
  w: World,
  sessionKey: string,
  agent: string,
): Promise<{ client: LocalClient; token: string }> {
  const minted = w.gw.sessionTokens.mint({
    hostId: 'h_aaaaaaaaaaaaaaaa',
    sessionKey,
    agent,
    machineId: null,
    bid: null,
  });
  const client = await LocalClient.connect(w.config.socketPath, { token: minted.token });
  cleanups.push(() => client.close());
  return { client, token: minted.token };
}

/** Run `cli(argv)` with `AIO_SESSION_TOKEN` temporarily bound to `token`. */
async function cliAsSession(token: string, argv: string[]) {
  const prevTok = process.env.AIO_SESSION_TOKEN;
  const prevPass = process.env.AIO_SESSION_PASS;
  process.env.AIO_SESSION_TOKEN = token;
  delete process.env.AIO_SESSION_PASS;
  try {
    return await cli(argv);
  } finally {
    if (prevTok === undefined) delete process.env.AIO_SESSION_TOKEN;
    else process.env.AIO_SESSION_TOKEN = prevTok;
    if (prevPass === undefined) delete process.env.AIO_SESSION_PASS;
    else process.env.AIO_SESSION_PASS = prevPass;
  }
}

describe('IO Rules Part C: Agent target delivery, ordinary resolve/answer_request, safety matrix, overturn, and handover', () => {
  it.each(['upstream', 'role', 'pinned', 'ineligible', 'cycle', 'cancel', 'decline', 'preempt'] as const)(
    'one original obligation through %s handover, reconnect and racing answers #SI-12 #RQ-1 #IR-3 #IR-4 #RQ-8',
    async (route) => {
      const worker = 's:worker';
      const from = 's:first';
      const to = 's:next';
      const role = 'project lead';
      const reviews: string[] = [];
      const decisions: Decision[] = [];
      const cancel = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const request: BodyOf<'request.opened'> = {
        t: 'request.opened', requestId: 'r-1', kind: 'question', title: 'Choose a sample',
        questions: [{ id: 'q', text: 'Which sample should be used?' }], risk: {},
        allowedDecisions: ['answer', 'deny'], allowAlways: false, defaultDeny: false,
      };
      const script: FakeTurnScript = async (t) => {
        const key = sessionKeyOf(t);
        if (key === worker) {
          t.emit(request);
          if (route === 'cancel') {
            await cancel.promise;
            t.emit({ t: 'request.resolved', requestId: request.requestId, by: 'runtime_cancelled', decision: null, reason: 'withdrawn' });
          } else {
            decisions.push(await t.waitDecision(request.requestId));
            t.emit(request); // reconnect re-offer after the original task resumed
          }
        } else if (promptTextOf(t).includes('Request ID: r-1')) {
          reviews.push(key);
          await finish.promise;
        }
        t.emit({ t: 'text.snapshot', text: 'done', final: true }, { audience: 'answer' });
      };
      const w = await daemon({
        script, policy: { resolve: async () => ({ kind: 'human', principals: ['local:me'], routes: [] }) },
        raw: {
          sessionRetention: { manualOwnerSessions: true }, policy: { owners: ['local:me'] },
          rules: route === 'upstream' ? [] : [{
            id: 'sample-review', on: ['question'], when: { sessions: [worker] },
            steps: [
              { target: route === 'pinned' ? { kind: 'agent', sessionKey: from } : { kind: 'agent', role },
                standing: 'answer', timeout: '60s' },
              ...(route === 'pinned' ? [{ target: { kind: 'agent', sessionKey: to }, standing: 'answer', timeout: '60s' }] : []),
            ],
          }],
        },
      });
      cleanups.push(() => { finish.resolve(); cancel.resolve(); });
      const owner = await w.client();
      for (const sessionKey of [from, to]) await owner.createSession({ sessionKey });
      await owner.setSessionRole(from, role);
      await owner.createSession({ sessionKey: worker, ...(route === 'upstream' ? { dispatchedBy: `role:${role}` } : {}) });
      const previous = await connectSessionClient(w, from, 'default');
      const next = await connectSessionClient(w, to, 'default');
      const current = async () => (await owner.requestsList({ sessionKey: worker })).requests;
      await owner.input(worker, 'pick a sample');
      await until(() => reviews.length === 1);
      const [original] = await current();
      expect(original?.history).toMatchObject([
        { kind: 'opened', by: worker, at: original!.openedAt },
        { kind: 'assigned', to: from, reason: route === 'pinned' ? 'rule' : route === 'upstream' ? 'upstream' : 'role' },
      ]);
      const turn = original!.turnId!;
      const late = { type: 'resolve', sessionKey: worker, requestId: request.requestId, expectedTurnId: turn,
        decision: { kind: 'deny' } } as const;
      const answer = { ...late, decision: { kind: 'answer', answers: { q: 'sample A' } } } as const;
      const decline = { ...late, note: 'Neither sample passed. token=sample-hidden' };
      let declined = false;
      const change = { role, from, to, opId: 'handover-1' };
      if (route === 'ineligible') {
        // The owner may give a role to an isolated session. Its role alone
        // must never give it standing to answer this existing request.
        (w.gw as unknown as { moduleSessionIsolated: Map<string, boolean> }).moduleSessionIsolated.set(to, true);
      }
      const moved = await owner.roleHandover(change);
      expect(moved.retired).toBeUndefined();
      expect(await owner.roleHandover(change)).toEqual(moved);
      expect(w.gw.index.archivedAt(from)).toBeUndefined();
      expect(await current()).toHaveLength(1);
      const [after] = await current();
      expect(after).toMatchObject({ requestId: original!.requestId, turnId: turn, openedAt: original!.openedAt });
      await expect(previous.client.command(late)).rejects.toMatchObject({ code: expect.stringMatching(/forbidden|grant_expired/) });
      if (route === 'pinned' || route === 'ineligible') {
        expect(after).toMatchObject({ resolverKind: 'human', passUp: { by: from, reason: 'role_handover' } });
        expect(after!.appointed).toBeUndefined();
        expect(after!.history?.map((e) => e.kind)).toEqual(['opened', 'assigned', 'passed_up']);
        await expect(next.client.command(late)).rejects.toMatchObject({ code: 'forbidden' });
      } else {
        await until(() => reviews.length === 2);
        expect(after!.appointed).toMatchObject({ sessionKey: to, deadlineAt: original!.appointed!.deadlineAt });
        expect(after!.history).toMatchObject([...original!.history!, { kind: 'transferred', by: from, to, reason: 'role_handover' }]);
        if (route === 'cancel') {
          cancel.resolve();
        } else if (route === 'decline') {
          await next.client.command(decline);
          declined = true;
          await expect(owner.command(answer)).rejects.toMatchObject({ code: 'already_resolved' });
        } else if (route === 'preempt') {
          const attempts = await Promise.allSettled([next.client.command(decline), owner.command(answer)]);
          expect(attempts.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
          declined = attempts[0].status === 'fulfilled';
        } else if (route === 'cycle') {
          await owner.roleHandover({ role, from: to, to: from });
          expect((await current())[0]?.passUp).toMatchObject({ by: to, reason: 'role_handover' });
        } else {
          const passed = await cliAsSession(next.token, [
            'answer', '--socket', w.config.socketPath, worker, request.requestId, '--turn', turn,
            '--pass-on', '--note', 'Both samples passed. Need your preference. token=sample-hidden', '--json',
          ]);
          expect(passed.code).toBe(0);
          expect(JSON.parse(passed.out)).toMatchObject({ ok: true, action: 'pass_up', escalated: true });
          const [open] = await current();
          expect(open!.passUp).toMatchObject({ by: to, reason: 'agent_pass_up', note: expect.stringContaining('Both samples passed') });
          expect(open!.history?.at(-1)).toMatchObject({ kind: 'passed_up', by: to, to: 'human', note: open!.passUp!.note });
          expect(JSON.stringify(open)).not.toContain('sample-hidden');
          await expect(next.client.command(late)).rejects.toMatchObject({ code: 'grant_expired' });
        }
      }
      if (route !== 'cancel' && route !== 'decline' && route !== 'preempt') {
        expect(decisions).toHaveLength(0);
        const reconnected = await w.client();
        const attempts = await Promise.allSettled([owner.command(answer), reconnected.command(answer)]);
        expect(attempts.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        expect(attempts.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'already_resolved' } });
      }
      await until(() => w.gw.hub.log.read(worker, 0).some((e) => e.body.t === 'turn.completed'));
      finish.resolve();
      expect(decisions).toEqual(route === 'cancel' ? [] : [declined ? decline.decision : answer.decision]);
      expect(w.gw.hub.log.read(worker, 0).filter((e) => e.body.t === 'request.resolved')).toHaveLength(1);
      expect(await current()).toEqual([]);
      expect(w.gw.requestWait.findActiveGrant(worker, request.requestId)).toBeUndefined();
      const row = w.gw.requestWait.get(worker, turn, request.requestId)!;
      expect(row.history.at(-1)).toMatchObject(route === 'cancel' ? { kind: 'cancelled' } : declined
        ? { kind: 'answered', by: to, reason: 'deny', note: expect.stringContaining('Neither sample passed.') }
        : { kind: 'answered', by: 'human', reason: 'answer' });
      expect(row.history.filter((step) => ['answered', 'cancelled'].includes(step.kind))).toHaveLength(1);
      expect(JSON.stringify(row.history)).not.toContain('sample-hidden');
      expect(reviews).toEqual(route === 'pinned' || route === 'ineligible' ? [from] : [from, to]);
      expect((await owner.dispatched()).dispatches.filter((d) => d.kind === 'request' && d.state === 'active')).toEqual([]);
      expect(w.gw.hub.log.read(from, 0).some((e) => e.body.t === 'session.ended')).toBe(false);
    },
  );

  it('Real two-session E2E: listen_items + WN-3 delivery, session-token resolve RPC (--choose/--text normalization), opt-in answer_request MCP, audit/prune exemption, and no legacy review_token unless opted-in #IR-3 #IR-4 #RQ-1 #RQ-8 #WN-3 #CF-6 #FD-5', async () => {
    const workerDecisions: Array<{ id: string; decision: Decision }> = [];
    const helperSeenInputs: InputRecord[] = [];
    const helperPrompts: string[] = [];
    const helperToolLists: string[][] = [];
    const mcpHelperPrompts: string[] = [];
    const mcpHelperToolLists: string[][] = [];
    let mcpAnswerRes: { isError: boolean; text: string } | undefined;
    let legacyMcpRes: { isError: boolean; text: string } | undefined;
    let helperClient!: LocalClient;
    let helperToken!: string;
    let socketPath = '';
    let workerTurn = 0;

    const script: FakeTurnScript = async (t) => {
      const sk = sessionKeyOf(t);
      const text = promptTextOf(t);

      if (sk === 's:worker') {
        workerTurn++;
        if (workerTurn === 1) {
          t.emit({
            t: 'request.opened',
            requestId: 'q-choose-1',
            kind: 'question',
            title: 'Select deploy ring',
            risk: {},
            questions: [
              {
                id: 'ring',
                text: 'Which deploy ring?',
                options: [{ label: 'canary' }, { label: 'staging' }],
              },
            ],
            allowedDecisions: ['answer', 'deny'],
            allowAlways: false,
            defaultDeny: false,
          });
          const d1 = await t.waitDecision('q-choose-1');
          workerDecisions.push({ id: 'q-choose-1', decision: d1 });
          t.emit({ t: 'text.snapshot', text: 'ring ok', final: true }, { audience: 'answer' });
          return;
        }
        if (workerTurn === 2) {
          t.emit({
            t: 'request.opened',
            requestId: 'q-text-2',
            kind: 'question',
            title: 'Pick rollout strategy',
            risk: {},
            questions: [{ id: 'strategy', text: 'Which rollout strategy?' }],
            allowedDecisions: ['answer', 'deny'],
            allowAlways: false,
            defaultDeny: false,
          });
          const d2 = await t.waitDecision('q-text-2');
          workerDecisions.push({ id: 'q-text-2', decision: d2 });
          t.emit({ t: 'text.snapshot', text: 'strategy ok', final: true }, { audience: 'answer' });
          return;
        }
        if (workerTurn === 3) {
          t.emit({
            t: 'request.opened',
            requestId: 'fc-med-3',
            kind: 'file_change',
            title: 'Update CHANGELOG.md',
            inputPreview: 'diff --git a/CHANGELOG.md b/CHANGELOG.md',
            risk: { writes: true },
            allowedDecisions: ['allow_once', 'allow_session', 'deny'],
            allowAlways: true,
            defaultDeny: false,
          });
          const d3 = await t.waitDecision('fc-med-3');
          workerDecisions.push({ id: 'fc-med-3', decision: d3 });
          t.emit({ t: 'text.snapshot', text: 'changelog ok', final: true }, { audience: 'answer' });
          return;
        }
      }

      if (sk === 's:worker-mcp') {
        t.emit({
          t: 'request.opened',
          requestId: 'mcp-q-1',
          kind: 'question',
          title: 'MCP answer_request check',
          risk: {},
          questions: [{ id: 'q0', text: 'Confirm MCP?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        const d = await t.waitDecision('mcp-q-1');
        workerDecisions.push({ id: 'mcp-q-1', decision: d });
        t.emit({ t: 'text.snapshot', text: 'mcp ok', final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:worker-legacy-mcp') {
        t.emit({
          t: 'request.opened',
          requestId: 'legacy-mcp-q-1',
          kind: 'question',
          title: 'Legacy MCP reply_appointed_request check',
          risk: {},
          questions: [{ id: 'q0', text: 'Confirm legacy MCP?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        const d = await t.waitDecision('legacy-mcp-q-1');
        workerDecisions.push({ id: 'legacy-mcp-q-1', decision: d });
        t.emit({ t: 'text.snapshot', text: 'legacy mcp ok', final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:helper') {
        helperSeenInputs.push(t.inputs[0]!);
        helperPrompts.push(text);
        const sess = w.harness.sessions.find((s) => s.args.sessionKey === 's:helper')!;
        helperToolLists.push(await mcpTools(sess.args.mcp));

        if (text.includes('Request ID: q-choose-1')) {
          // Native rules must NOT mint a legacy review_token (`rv_`) or populate `review_token_hash`.
          expect(text).not.toMatch(/rv_[a-f0-9]{48}/);
          const waitRow = w.gw.records.db
            .prepare('SELECT state, review_token_hash FROM request_wait_state WHERE session_key = ? AND request_id = ?')
            .get('s:worker', 'q-choose-1') as { state: string; review_token_hash: string | null } | undefined;
          expect(waitRow?.state).toBe('pending_agent');
          expect(waitRow?.review_token_hash).toBeNull();

          // Session-token RPC must reject `onBehalfOf` and non-`resolve` `ClientCommand` with `forbidden`.
          const onBehalfRes = await helperClient.exchange({
            type: 'command',
            command: {
              type: 'resolve',
              sessionKey: 's:worker',
              requestId: 'q-choose-1',
              decision: { kind: 'answer', answers: { ring: 'staging' } },
              onBehalfOf: 'chat-channel:alice',
            },
          });
          expect(onBehalfRes.ok).toBe(false);
          expect(onBehalfRes.error?.code).toBe('forbidden');

          const nonResolveRes = await helperClient.exchange({
            type: 'command',
            command: {
              type: 'input',
              sessionKey: 's:worker',
              mode: 'queue',
              input: { content: [{ type: 'text', text: 'unauthorized' }] },
            },
          });
          expect(nonResolveRes.ok).toBe(false);
          expect(nonResolveRes.error?.code).toBe('forbidden');

          // Answer via `aio answer --choose 2` (`*choose` normalization).
          const cliRes = await cliAsSession(helperToken, [
            'answer',
            '--socket',
            socketPath,
            's:worker',
            'q-choose-1',
            '--choose',
            '2',
            '--note',
            'Chose staging via CLI',
            '--json',
          ]);
          expect(cliRes.code).toBe(0);
          expect(JSON.parse(cliRes.out)).toEqual({
            ok: true,
            action: 'answer',
            sessionKey: 's:worker',
            requestId: 'q-choose-1',
            settled: true,
          });
          t.emit({ t: 'text.snapshot', text: 'answered q-choose-1', final: true }, { audience: 'answer' });
          return;
        }

        if (text.includes('Request ID: q-text-2')) {
          expect(text).not.toMatch(/rv_[a-f0-9]{48}/);
          // Answer via session-token RPC `command { command: { type: 'resolve', ... } }` with `*` normalization.
          const rpcRes = await helperClient.command({
            type: 'resolve',
            sessionKey: 's:worker',
            requestId: 'q-text-2',
            decision: { kind: 'answer', answers: { '*': 'blue-green' } },
            note: 'Normalized text answer',
          } as ClientCommand);
          expect(rpcRes).toEqual({
            ok: true,
            action: 'answer',
            sessionKey: 's:worker',
            requestId: 'q-text-2',
            settled: true,
          });
          t.emit({ t: 'text.snapshot', text: 'answered q-text-2', final: true }, { audience: 'answer' });
          return;
        }

        if (text.includes('Request ID: fc-med-3')) {
          expect(text).not.toMatch(/rv_[a-f0-9]{48}/);
          const rpcRes = await helperClient.command({
            type: 'resolve',
            sessionKey: 's:worker',
            requestId: 'fc-med-3',
            decision: { kind: 'allow_once' },
            note: 'Workspace changelog edit verified',
          } as ClientCommand);
          expect(rpcRes).toEqual({
            ok: true,
            action: 'answer',
            sessionKey: 's:worker',
            requestId: 'fc-med-3',
            settled: true,
          });
          t.emit({ t: 'text.snapshot', text: 'approved fc-med-3', final: true }, { audience: 'answer' });
          return;
        }
      }

      if (sk === 's:mcp-helper') {
        mcpHelperPrompts.push(text);
        expect(text).not.toMatch(/rv_[a-f0-9]{48}/);
        const sess = w.harness.sessions.find((s) => s.args.sessionKey === 's:mcp-helper')!;
        mcpHelperToolLists.push(await mcpTools(sess.args.mcp));
        mcpAnswerRes = await mcpCall(
          sess.args.mcp,
          'answer_request',
          {
            session_key: 's:worker-mcp',
            request_id: 'mcp-q-1',
            action: 'answer',
            decision: { kind: 'answer', answers: { q0: 'confirmed-via-answer-request' } },
            note: 'Answered via opt-in answer_request MCP tool',
          },
          'toolu_mcp_answer_1',
        );
        t.emit({ t: 'text.snapshot', text: 'mcp helper done', final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:legacy-mcp-helper') {
        // An older config naming `reply_appointed_request` still loads: the name stands for `answer_request`, and the
        // prompt carries no token; the agent answers with the ordinary tool (decision 86).
        expect(text).not.toMatch(/rv_[a-f0-9]{48}/);
        expect(text).not.toContain('aio request reply');
        expect(text).toContain('answer_request');
        const sess = w.harness.sessions.find((s) => s.args.sessionKey === 's:legacy-mcp-helper')!;
        const legacyTools = await mcpTools(sess.args.mcp);
        expect(legacyTools).toContain('answer_request');
        expect(legacyTools).not.toContain('reply_appointed_request');
        legacyMcpRes = await mcpCall(
          sess.args.mcp,
          'answer_request',
          {
            session_key: 's:worker-legacy-mcp',
            request_id: 'legacy-mcp-q-1',
            action: 'answer',
            decision: { kind: 'answer', answers: { q0: 'confirmed-via-legacy-mcp' } },
            note: 'Legacy MCP alias works',
          },
          'toolu_legacy_mcp_1',
        );
        t.emit({ t: 'text.snapshot', text: 'legacy mcp helper done', final: true }, { audience: 'answer' });
        return;
      }
    };

    const chatChannel = new FakeChannel('chat-channel', CARD_CAPS);
    const w = await daemon({
      script,
      moreChannels: [chatChannel],
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['chat-channel:alice', 'local:me'], routes: [] }),
      },
      raw: {
        outputTools: true,
        policy: { owners: ['chat-channel:alice', 'local:me'] },
        agents: {
          'worker-agent': { harness: 'claude-code' },
          'helper-agent': { harness: 'claude-code', tools: true },
          'mcp-helper': { harness: 'claude-code', tools: ['answer_request'] },
          'legacy-mcp-helper': { harness: 'claude-code', tools: ['reply_appointed_request'] },
        },
        defaultAgent: 'worker-agent',
        rules: [
          {
            id: 'rule-q-low',
            on: ['question'],
            when: { sessions: ['s:worker'], kinds: ['question'], maxRisk: 'low' },
            steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:helper' }, standing: 'answer', timeout: '30s' }],
          },
          {
            id: 'rule-fc-med',
            on: ['approval'],
            when: { sessions: ['s:worker'], kinds: ['file_change'], maxRisk: 'medium' },
            steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:helper' }, standing: 'answer', timeout: '30s' }],
          },
          {
            id: 'rule-mcp-q',
            on: ['question'],
            when: { sessions: ['s:worker-mcp'], kinds: ['question'], maxRisk: 'low' },
            steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:mcp-helper' }, standing: 'answer', timeout: '30s' }],
          },
          {
            id: 'rule-legacy-mcp-q',
            on: ['question'],
            when: { sessions: ['s:worker-legacy-mcp'], kinds: ['question'], maxRisk: 'low' },
            steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:legacy-mcp-helper' }, standing: 'answer', timeout: '30s' }],
          },
          {
            id: 'owner-feed',
            on: ['request'],
            steps: [
              { after: '0s', target: { kind: 'inbox' }, standing: 'answer' },
              {
                after: '10s',
                target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-owner' },
                standing: 'answer',
              },
            ],
          },
        ],
      },
    });
    socketPath = w.config.socketPath;

    const owner = await w.client();
    for (const [sk, ag] of [
      ['s:worker', 'worker-agent'],
      ['s:worker-mcp', 'worker-agent'],
      ['s:worker-legacy-mcp', 'worker-agent'],
      ['s:helper', 'helper-agent'],
      ['s:mcp-helper', 'mcp-helper'],
      ['s:legacy-mcp-helper', 'legacy-mcp-helper'],
    ] as const) {
      await owner.createSession({ sessionKey: sk, agent: ag });
    }
    ({ client: helperClient, token: helperToken } = await connectSessionClient(w, 's:helper', 'helper-agent'));

    // Turn 1: low-risk question answered via `aio answer --choose 2`
    await owner.input('s:worker', 'deploy ring');
    await until(() => workerDecisions.length === 1, 5000);
    await until(() => w.gw.hub.log.read('s:worker', 0).filter((e) => e.body.t === 'turn.completed').length === 1, 5000);
    expect(workerDecisions[0]).toEqual({ id: 'q-choose-1', decision: { kind: 'answer', answers: { ring: 'staging' } } });

    // Verify `listen_items` (`kind: 'request'`) + `WN-3` hosted `system` input delivery
    const listenRow = w.gw.records.db
      .prepare(`SELECT kind, state, meta_json FROM listen_items WHERE target = 's:helper' AND request_id = 'q-choose-1'`)
      .get() as { kind: string; state: string; meta_json: string } | undefined;
    expect(listenRow).toMatchObject({ kind: 'request', state: 'delivered' });
    expect(JSON.parse(listenRow!.meta_json)).toMatchObject({
      ruleId: 'rule-q-low',
      stepIndex: 0,
      standing: 'answer',
      delegationChain: ['s:worker'],
    });
    expect(helperSeenInputs[0]!.origin.adapter).toBe('rule');
    expect(helperSeenInputs[0]!.delegationChain).toEqual(['s:worker']);
    expect('delegationChain' in helperSeenInputs[0]!.channelContext).toBe(false);
    expect('reviewToken' in helperSeenInputs[0]!.channelContext).toBe(false);

    // Default `tools: true` agent must NOT see opt-in `answer_request` or `reply_appointed_request` (`CF-6`).
    expect(helperToolLists[0]).not.toContain('answer_request');
    expect(helperToolLists[0]).not.toContain('reply_appointed_request');

    // Reusing settled grant fails with `grant_expired` (`RQ-1`).
    await expect(
      helperClient.command({
        type: 'resolve',
        sessionKey: 's:worker',
        requestId: 'q-choose-1',
        passOn: true,
      } as unknown as ClientCommand),
    ).rejects.toMatchObject({ code: 'grant_expired' });

    // Turn 2: low-risk text question answered via `*` normalization
    await owner.input('s:worker', 'pick strategy');
    await until(() => workerDecisions.length === 2, 5000);
    await until(() => w.gw.hub.log.read('s:worker', 0).filter((e) => e.body.t === 'turn.completed').length === 2, 5000);
    expect(workerDecisions[1]).toEqual({ id: 'q-text-2', decision: { kind: 'answer', answers: { strategy: 'blue-green' } } });

    // Turn 3: medium-risk file_change answered via `allow_once`
    await owner.input('s:worker', 'edit changelog');
    await until(() => workerDecisions.length === 3, 5000);
    await until(() => w.gw.hub.log.read('s:worker', 0).filter((e) => e.body.t === 'turn.completed').length === 3, 5000);
    expect(workerDecisions[2]).toEqual({ id: 'fc-med-3', decision: { kind: 'allow_once' } });

    // Attribution carries `by.kind = 'agent'`, `by.ruleId`, and `by.where = 'rule:<id>'` (`RQ-8`).
    const resolved1 = w.gw.hub.log
      .read('s:worker', 0)
      .find((e) => e.body.t === 'request.resolved' && (e.body as BodyOf<'request.resolved'>).requestId === 'q-choose-1')
      ?.body as BodyOf<'request.resolved'>;
    expect(resolved1.by).toMatchObject({
      kind: 'agent',
      id: 'agent:helper-agent',
      where: 'rule:rule-q-low',
      ruleId: 'rule-q-low',
      appointmentId: 'rule-q-low',
      appointedBy: 'chat-channel:alice',
    });

    // Turn 4: opt-in `answer_request` MCP tool (`CF-6`)
    await owner.input('s:worker-mcp', 'ask mcp');
    await until(() => workerDecisions.length === 4 && mcpAnswerRes !== undefined, 5000);
    expect(mcpHelperToolLists[0]).toEqual(['answer_request']);
    expect(mcpHelperPrompts[0]).toContain('answer_request');
    expect(mcpAnswerRes?.isError).toBe(false);
    expect(JSON.parse(mcpAnswerRes!.text)).toEqual({
      ok: true,
      action: 'answer',
      sessionKey: 's:worker-mcp',
      requestId: 'mcp-q-1',
      settled: true,
    });
    expect(workerDecisions[3]).toEqual({
      id: 'mcp-q-1',
      decision: { kind: 'answer', answers: { q0: 'confirmed-via-answer-request' } },
    });

    // Turn 5: an agent configured with the old `reply_appointed_request` name answers with `answer_request`.
    await owner.input('s:worker-legacy-mcp', 'ask legacy mcp');
    await until(() => workerDecisions.length === 5 && legacyMcpRes !== undefined, 5000);
    expect(legacyMcpRes?.isError).toBe(false);
    expect(workerDecisions[4]).toEqual({
      id: 'legacy-mcp-q-1',
      decision: { kind: 'answer', answers: { q0: 'confirmed-via-legacy-mcp' } },
    });

    // Owner notices (`request.answered_by_agent`) + chat-channel feed notices + audit list (`requests.appointed.list` + CLI)
    const notices = (await owner.noticesRead()).notices;
    expect(notices.filter((n) => n.block.event === 'notice' && n.block.code === 'request.answered_by_agent').length).toBeGreaterThanOrEqual(4);
    await until(() => chatChannel.sent.filter((s) => s.msg.text.includes('answered for you by')).length >= 4, 5000);

    const byAgentRpc = await owner.requestsAppointedList({ sessionKey: 's:worker' });
    expect(byAgentRpc.decisions).toHaveLength(3);
    expect(byAgentRpc.decisions.find((d) => d.requestId === 'q-choose-1')).toMatchObject({
      ruleId: 'rule-q-low',
      appointmentId: 'rule-q-low',
      delegateSessionKey: 's:helper',
      note: 'Chose staging via CLI',
    });

    // Happy-path DispatchStore accounting: every agent-answered request settled its dispatch as 'completed' (zero leaked 'open' rows).
    const allDispatches = (await owner.dispatched()).dispatches;
    expect(allDispatches.length).toBeGreaterThanOrEqual(5);
    expect(allDispatches.filter((d) => d.state === 'open')).toHaveLength(0);
    expect(allDispatches.every((d) => d.state === 'completed')).toBe(true);

    const byAgentCli = await cli(['requests', '--by-agent', '--session', 's:worker-mcp', '--socket', socketPath, '--json']);
    expect(byAgentCli.code).toBe(0);
    const parsedCli = JSON.parse(byAgentCli.out) as { decisions: AppointedDecision[] };
    expect(parsedCli.decisions).toHaveLength(1);
    expect(parsedCli.decisions[0]).toMatchObject({
      ruleId: 'rule-mcp-q',
      delegateSessionKey: 's:mcp-helper',
      note: 'Answered via opt-in answer_request MCP tool',
    });

    // `requestWait.prune()` MUST preserve agent-answered audit rows (`answered_by_json IS NOT NULL`)!
    const deleted = w.gw.requestWait.prune(Date.now() + 365 * 86_400_000);
    expect(deleted).toBe(0);
    expect(w.gw.requestWait.listAgentAnswers({ sessionKey: 's:worker' })).toHaveLength(3);
    expect(w.gw.requestWait.listAgentAnswers({ sessionKey: 's:worker-mcp' })).toHaveLength(1);
  });

  it('Pass-on, no-reply, timeout, and multi-agent fallback (NEVER answers), timed push anchored to waitingSince, and owner passOn rejection #IR-3 #IR-4 #RQ-1 #RQ-7 #RQ-8 #FD-5', async () => {
    const workerDecisions = new Map<string, Decision>();
    let hPassonClient!: LocalClient;
    let hPassonToken!: string;
    let hPasson2Client!: LocalClient;
    let hNoreplyClient!: LocalClient;
    let hTimeoutClient!: LocalClient;
    let hFinalClient!: LocalClient;
    let escStartAt = 0;

    const script: FakeTurnScript = async (t) => {
      const sk = sessionKeyOf(t);
      const text = promptTextOf(t);

      if (sk === 's:worker-multi') {
        t.emit({
          t: 'request.opened',
          requestId: 'req-multi-1',
          kind: 'question',
          title: 'Multi-agent fallback question',
          risk: {},
          questions: [{ id: 'q0', text: 'Proceed with release?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        workerDecisions.set('req-multi-1', await t.waitDecision('req-multi-1'));
        t.emit({ t: 'text.snapshot', text: 'multi done', final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:worker-esc') {
        escStartAt = Date.now();
        t.emit({
          t: 'request.opened',
          requestId: 'req-esc-1',
          kind: 'question',
          title: 'Escalate to owner after agent chain',
          risk: {},
          questions: [{ id: 'q0', text: 'Deploy prod?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        workerDecisions.set('req-esc-1', await t.waitDecision('req-esc-1'));
        t.emit({ t: 'text.snapshot', text: 'esc done', final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:h-passon') {
        const res = await cliAsSession(hPassonToken, [
          'answer',
          '--socket',
          w.config.socketPath,
          's:worker-multi',
          'req-multi-1',
          '--pass-on',
          '--note',
          'Step 0 unsure',
          '--json',
        ]);
        expect(res.code).toBe(0);
        expect(JSON.parse(res.out)).toMatchObject({ ok: true, action: 'pass_up', escalated: true });
        t.emit({ t: 'text.snapshot', text: 'passed on step 0', final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:h-noreply') {
        // Complete turn WITHOUT calling resolve -> `agent_no_reply` must pass on to step 2!
        t.emit({ t: 'text.snapshot', text: 'Step 1 reviewed logs but could not decide', final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:h-final') {
        // Verify combined pass-up notes from step 0 and step 1 arrived cleanly or request is still open.
        const res = await hFinalClient.command({
          type: 'resolve',
          sessionKey: 's:worker-multi',
          requestId: 'req-multi-1',
          decision: { kind: 'answer', answers: { q0: 'yes-from-step-2' } },
          note: 'Step 2 resolved',
        } as ClientCommand);
        expect(res).toMatchObject({ ok: true, settled: true });
        t.emit({ t: 'text.snapshot', text: 'answered step 2', final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:h-passon-2') {
        await hPasson2Client.command({
          type: 'resolve',
          sessionKey: 's:worker-esc',
          requestId: 'req-esc-1',
          passOn: true,
          note: 'Needs specialist or owner',
        } as unknown as ClientCommand);
        t.emit({ t: 'text.snapshot', text: 'passed to timeout step', final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:h-timeout') {
        expect(text).toContain('Request ID: req-esc-1');
        // Hang until aborted without answering -> 5s step timeout must pass on to owner!
        await new Promise<void>((r) => t.signal.addEventListener('abort', () => r(), { once: true }));
      }
    };

    const chatChannel = new FakeChannel('chat-channel', CARD_CAPS);
    const w = await daemon({
      script,
      moreChannels: [chatChannel],
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['chat-channel:alice', 'local:me'], routes: [] }),
      },
      raw: {
        policy: { owners: ['chat-channel:alice', 'local:me'] },
        agents: { 'worker-agent': { harness: 'claude-code' }, 'helper-agent': { harness: 'claude-code' } },
        defaultAgent: 'worker-agent',
        rules: [
          {
            id: 'multi-fallback',
            on: ['question'],
            when: { sessions: ['s:worker-multi'], kinds: ['question'], maxRisk: 'low' },
            steps: [
              { after: '0s', target: { kind: 'agent', sessionKey: 's:h-passon' }, standing: 'answer', timeout: '5s' },
              { after: '0s', target: { kind: 'agent', sessionKey: 's:h-noreply' }, standing: 'answer', timeout: '5s' },
              { after: '0s', target: { kind: 'agent', sessionKey: 's:h-final' }, standing: 'answer', timeout: '5s' },
            ],
          },
          {
            id: 'esc-fallback',
            on: ['question'],
            when: { sessions: ['s:worker-esc'], kinds: ['question'], maxRisk: 'low' },
            steps: [
              { after: '0s', target: { kind: 'agent', sessionKey: 's:h-passon-2' }, standing: 'answer', timeout: '5s' },
              { after: '0s', target: { kind: 'agent', sessionKey: 's:h-timeout' }, standing: 'answer', timeout: '5s' },
            ],
          },
          {
            id: 'esc-owner-channel',
            on: ['request'],
            when: { sessions: ['s:worker-esc'] },
            steps: [
              { after: '0s', target: { kind: 'inbox' }, standing: 'answer' },
              {
                after: '450ms',
                target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-owner' },
                standing: 'answer',
              },
            ],
          },
        ],
      },
    });

    const owner = await w.client();
    for (const sk of ['s:worker-multi', 's:worker-esc']) {
      await owner.createSession({ sessionKey: sk, agent: 'worker-agent' });
    }
    for (const sk of ['s:h-passon', 's:h-noreply', 's:h-final', 's:h-passon-2', 's:h-timeout']) {
      await owner.createSession({ sessionKey: sk, agent: 'helper-agent' });
    }
    ({ client: hPassonClient, token: hPassonToken } = await connectSessionClient(w, 's:h-passon', 'helper-agent'));
    ({ client: hNoreplyClient } = await connectSessionClient(w, 's:h-noreply', 'helper-agent'));
    ({ client: hFinalClient } = await connectSessionClient(w, 's:h-final', 'helper-agent'));
    ({ client: hPasson2Client } = await connectSessionClient(w, 's:h-passon-2', 'helper-agent'));
    ({ client: hTimeoutClient } = await connectSessionClient(w, 's:h-timeout', 'helper-agent'));

    // Part A: 3-step multi-agent fallback (passOn -> agent_no_reply -> answer)
    await owner.input('s:worker-multi', 'run multi fallback');
    await until(() => workerDecisions.has('req-multi-1'), 5000);
    expect(workerDecisions.get('req-multi-1')).toEqual({ kind: 'answer', answers: { q0: 'yes-from-step-2' } });
    expect(w.gw.requestWait.findLatestBySessionReq('s:worker-multi', 'req-multi-1')?.history).toMatchObject([
      { kind: 'opened' },
      { kind: 'assigned', to: 's:h-passon' },
      { kind: 'passed_up', by: 's:h-passon', to: 's:h-noreply', reason: 'agent_pass_up', note: 'Step 0 unsure' },
      { kind: 'assigned', to: 's:h-noreply' },
      { kind: 'passed_up', by: 's:h-noreply', to: 's:h-final', reason: 'agent_no_reply', note: 'Step 1 reviewed logs but could not decide' },
      { kind: 'assigned', to: 's:h-final' },
      { kind: 'answered', by: 's:h-final', note: 'Step 2 resolved' },
    ]);
    // Revoked/superseded grants from step 0 and step 1 are rejected (`forbidden` once step 2 owns the row)
    await expect(
      hPassonClient.command({ type: 'resolve', sessionKey: 's:worker-multi', requestId: 'req-multi-1', decision: { kind: 'deny' } } as ClientCommand),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      hNoreplyClient.command({ type: 'resolve', sessionKey: 's:worker-multi', requestId: 'req-multi-1', decision: { kind: 'deny' } } as ClientCommand),
    ).rejects.toMatchObject({ code: 'forbidden' });
    // Note: chat-channel received NO push for s:worker-multi (settled inside agent chain)
    expect(chatChannel.sent).toHaveLength(0);

    // Part B: Pass-on -> step timeout (5s) -> escalates to owner inbox + timed chat-channel push anchored to waitingSince!
    await owner.input('s:worker-esc', 'run escalation');
    const escOpen = await untilAsync(async () => {
      const list = await owner.requestsList({ sessionKey: 's:worker-esc' });
      return list.requests.find((r) => r.requestId === 'req-esc-1' && r.waitState === 'open' && r.resolverKind === 'human') ?? false;
    }, 8000);

    expect(escOpen.passUp?.reason).toBe('agent_timeout');
    expect(escOpen.passUp?.by).toBe('s:h-timeout');
    expect(escOpen.passUp?.note).toContain('Needs specialist or owner');
    expect(escOpen.history?.slice(-3)).toMatchObject([
      { kind: 'passed_up', by: 's:h-passon-2', reason: 'agent_pass_up', note: 'Needs specialist or owner' },
      { kind: 'assigned', to: 's:h-timeout' },
      { kind: 'passed_up', by: 's:h-timeout', to: 'human', reason: 'agent_timeout' },
    ]);
    expect(escOpen.waitingSince).toBeGreaterThanOrEqual(escStartAt + 4500);
    // Timeout NEVER synthesizes an answer!
    expect(workerDecisions.has('req-esc-1')).toBe(false);

    // Grant revoked + DispatchStore settled as `timeout` + late call fails with `grant_expired`.
    const waitRow = w.gw.records.db
      .prepare('SELECT state, dispatch_id FROM request_wait_state WHERE session_key = ? AND request_id = ?')
      .get('s:worker-esc', 'req-esc-1') as { state: string; dispatch_id: string };
    expect(waitRow.state).toBe('open');
    const disp = (await owner.dispatched()).dispatches.find((d) => d.id === waitRow.dispatch_id);
    expect(disp?.state).toBe('timeout');
    await expect(
      hTimeoutClient.command({ type: 'resolve', sessionKey: 's:worker-esc', requestId: 'req-esc-1', decision: { kind: 'allow_once' } } as ClientCommand),
    ).rejects.toMatchObject({ code: 'grant_expired' });

    // Owner `Gateway.command` MUST reject `passOn: true` with `bad_request`!
    await expect(
      owner.command({
        type: 'resolve',
        sessionKey: 's:worker-esc',
        requestId: 'req-esc-1',
        passOn: true,
      } as unknown as ClientCommand),
    ).rejects.toMatchObject({ code: 'bad_request' });

    const ownerCliPassOn = await cli([
      'answer',
      '--socket',
      w.config.socketPath,
      's:worker-esc',
      'req-esc-1',
      '--pass-on',
    ]);
    expect(ownerCliPassOn.code).toBe(65);

    // Timed `chat-channel` push anchored to `waitingSince` fires ~450ms after escalation with passUp note!
    await until(() => chatChannel.sent.length === 1, 3000);
    expect(chatChannel.sent[0]!.msg.text).toContain('Deploy prod?');
    expect(chatChannel.sent[0]!.msg.text).toContain('Passed up by s:h-timeout (agent_timeout)');
    expect(chatChannel.sent[0]!.msg.text).toContain('Needs specialist or owner');
    expect(Date.now()).toBeGreaterThanOrEqual(escOpen.waitingSince! + 400);

    // Owner answers cleanly and settles + closes card (`FD-5`).
    await owner.command({
      type: 'resolve',
      sessionKey: 's:worker-esc',
      requestId: 'req-esc-1',
      decision: { kind: 'answer', answers: { q0: 'prod-approved' } },
    });
    await until(() => workerDecisions.has('req-esc-1'), 3000);
    expect(workerDecisions.get('req-esc-1')).toEqual({ kind: 'answer', answers: { q0: 'prod-approved' } });
    await until(() => chatChannel.sent[0]!.edits.length === 1, 3000);
  }, 15_000);

  it('Safety & refusal matrix: RQ-6 high-risk/permissions, secret blocking & observe redaction, self-answer, allow_session/native, forbidden targets, unavailable target, and listen.next puller protection #IR-3 #IR-4 #RQ-6 #RQ-8 #RF-16 #ID-10', async () => {
    const helperSeenPrompts: string[] = [];
    const observerSeenTexts: string[] = [];
    let helperClient!: LocalClient;
    let helperToken!: string;
    let selfClient!: LocalClient;
    let selfToken!: string;
    let socketPath = '';

    const script: FakeTurnScript = async (t) => {
      const sk = sessionKeyOf(t);
      const text = promptTextOf(t);

      if (sk === 's:helper') {
        helperSeenPrompts.push(text);
        await new Promise<void>((r) => t.signal.addEventListener('abort', () => r(), { once: true }));
        return;
      }

      if (sk === 's:observer') {
        observerSeenTexts.push(text);
        t.emit({ t: 'text.snapshot', text: 'observed', final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:observed-screen') {
        t.emit({
          t: 'session.bound',
          nativeId: 'nat-obs-screen',
          observe: { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript' },
        });
        t.emit({
          t: 'request.opened',
          requestId: 'obs-screen-1',
          kind: 'file_change',
          title: 'Observed terminal write',
          risk: { writes: true },
          allowedDecisions: ['allow_once', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision('obs-screen-1');
        return;
      }

      if (sk === 's:worker-high') {
        const shapes: Array<BodyOf<'request.opened'>> = [
          { t: 'request.opened', requestId: 'hr-elev', kind: 'file_change', title: 'Elevated edit', risk: { writes: true, elevated: true }, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: false },
          { t: 'request.opened', requestId: 'hr-perm', kind: 'permissions', title: 'Network perm', risk: { elevated: true }, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true },
          { t: 'request.opened', requestId: 'hr-tool-w', kind: 'tool_approval', title: 'Shell write', risk: { writes: true }, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true },
          { t: 'request.opened', requestId: 'hr-secret', kind: 'question', title: 'Secret API key', risk: {}, questions: [{ id: 'sec', text: 'Paste TOP_SECRET_KEY_PROMPT', secret: true }], allowedDecisions: ['answer', 'deny'], allowAlways: false, defaultDeny: false },
        ];
        for (const s of shapes) t.emit(s);
        await Promise.all(shapes.map((s) => t.waitDecision(s.requestId)));
        return;
      }

      if (sk === 's:worker-self') {
        t.emit({
          t: 'request.opened',
          requestId: 'self-req-1',
          kind: 'question',
          title: 'Self question',
          risk: {},
          questions: [{ id: 'q0', text: 'Self?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision('self-req-1');
        return;
      }

      if (sk === 's:worker-guards') {
        t.emit({
          t: 'request.opened',
          requestId: 'guard-fc-1',
          kind: 'file_change',
          title: 'Guard check edit',
          risk: { writes: true },
          allowedDecisions: ['allow_once', 'allow_session', 'deny', 'native'],
          allowAlways: true,
          defaultDeny: false,
        });
        await t.waitDecision('guard-fc-1');
        return;
      }

      if (sk === 's:worker-unavail') {
        t.emit({
          t: 'request.opened',
          requestId: 'unavail-q-1',
          kind: 'question',
          title: 'Archived delegate test',
          risk: {},
          questions: [{ id: 'q0', text: 'OK?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision('unavail-q-1');
        return;
      }

      if (sk === 's:worker-iso-del') {
        t.emit({
          t: 'request.opened',
          requestId: 'iso-del-q-1',
          kind: 'question',
          title: 'Isolated at delivery test',
          risk: {},
          questions: [{ id: 'q0', text: 'OK?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision('iso-del-q-1');
        return;
      }

      t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
    };

    const w = await daemon({
      script,
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['fake:alice', 'local:me'], routes: [] }),
      },
      raw: {
        policy: { owners: ['fake:alice', 'local:me'] },
        agents: { 'worker-agent': { harness: 'claude-code' }, 'helper-agent': { harness: 'claude-code' } },
        defaultAgent: 'worker-agent',
        bindings: [
          {
            id: 'grp-bind',
            match: { channel: 'fake', conversation: 'grp-room' },
            on: 'dispatch',
            agent: 'worker-agent',
          },
        ],
        rules: [
          {
            id: 'wide-helper',
            on: ['request'],
            when: {
              sessions: ['s:worker-high', 's:worker-guards'],
              kinds: ['tool_approval', 'file_change', 'question', 'elicitation'],
              maxRisk: 'medium',
            },
            steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:helper' }, standing: 'answer', timeout: '30s' }],
          },
          {
            id: 'observe-secret',
            on: ['question'],
            when: { sessions: ['s:worker-high'] },
            steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:observer' }, standing: 'observe' }],
          },
          {
            id: 'self-rule',
            on: ['question'],
            when: { sessions: ['s:worker-self'] },
            steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:worker-self' }, standing: 'answer', timeout: '30s' }],
          },
          {
            id: 'unavail-rule',
            on: ['question'],
            when: { sessions: ['s:worker-unavail'] },
            steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:archived-del' }, standing: 'answer', timeout: '30s' }],
          },
          {
            id: 'iso-deliv-rule',
            on: ['question'],
            when: { sessions: ['s:worker-iso-del'] },
            steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:deliv-isolated' }, standing: 'answer', timeout: '30s' }],
          },
        ],
      },
    });
    socketPath = w.config.socketPath;

    const owner = await w.client();
    for (const [sk, ag] of [
      ['s:worker-high', 'worker-agent'],
      ['s:worker-self', 'worker-agent'],
      ['s:worker-guards', 'worker-agent'],
      ['s:worker-unavail', 'worker-agent'],
      ['s:worker-iso-del', 'worker-agent'],
      ['s:observed-screen', 'worker-agent'],
      ['s:helper', 'helper-agent'],
      ['s:observer', 'helper-agent'],
      ['s:archived-del', 'helper-agent'],
      ['s:deliv-isolated', 'helper-agent'],
    ] as const) {
      await owner.createSession({ sessionKey: sk, agent: ag });
    }
    ({ client: helperClient, token: helperToken } = await connectSessionClient(w, 's:helper', 'helper-agent'));
    ({ client: selfClient, token: selfToken } = await connectSessionClient(w, 's:worker-self', 'worker-agent'));

    // 1) `rules.add` validation refuses `maxRisk: 'high'`, `kinds: ['permissions']`, and forbidden targets (`run:*`, shared, isolated)
    await expect(
      owner.rulesAdd({
        on: ['request'],
        when: { agents: ['worker-agent'], maxRisk: 'high' },
        steps: [{ target: { kind: 'agent', sessionKey: 's:helper' }, standing: 'answer' }],
      }),
    ).rejects.toMatchObject({ code: 'high_risk_human_only' });

    await expect(
      owner.rulesAdd({
        on: ['request'],
        when: { agents: ['worker-agent'], kinds: ['permissions'], maxRisk: 'low' },
        steps: [{ target: { kind: 'agent', sessionKey: 's:helper' }, standing: 'answer' }],
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });

    await expect(
      owner.rulesAdd({
        on: ['request'],
        when: { agents: ['worker-agent'] },
        steps: [{ target: { kind: 'agent', sessionKey: 'run:job-1' }, standing: 'answer' }],
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });

    await w.chat.inject({
      id: 'grp-msg-1',
      conversation: { id: 'grp-room', kind: 'group' },
      sender: { channelUserId: 'bob', evidence: 'platform_signed' },
      text: 'hello group',
    });
    const groupSessionKey = 'fake:default:grp-room';
    await until(() => w.gw.hub.log.read(groupSessionKey, 0).some((e) => e.body.t === 'turn.completed'), 3000);

    await expect(
      owner.rulesAdd({
        on: ['request'],
        when: { agents: ['worker-agent'] },
        steps: [{ target: { kind: 'agent', sessionKey: groupSessionKey }, standing: 'answer' }],
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });
    await expect(
      owner.rulesAdd({
        on: ['request'],
        steps: [{ target: { kind: 'agent', sessionKey: groupSessionKey }, standing: 'observe' }],
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });

    (w.gw as unknown as { moduleSessionIsolated: Map<string, boolean> }).moduleSessionIsolated.set('s:isolated-mod', true);
    await expect(
      owner.rulesAdd({
        on: ['request'],
        when: { agents: ['worker-agent'] },
        steps: [{ target: { kind: 'agent', sessionKey: 's:isolated-mod' }, standing: 'answer' }],
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });
    await expect(
      owner.rulesAdd({
        on: ['request'],
        steps: [{ target: { kind: 'agent', sessionKey: 's:isolated-mod' }, standing: 'observe' }],
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });

    // A followed terminal is not a forbidden target (decision 68): `standing: 'answer'` to it is taken.
    await owner.input('s:observed-screen', 'open observed');
    await until(() => w.gw.hub.snapshot('s:observed-screen').pendingRequests.length === 1, 3000);
    const obsTarget = await owner.rulesAdd({
      on: ['request'],
      when: { sessions: ['s:nobody'] },
      steps: [{ target: { kind: 'agent', sessionKey: 's:observed-screen' }, standing: 'answer' }],
    });
    await owner.rulesRemove(obsTarget.rule.id);

    // 2) High-risk, permissions, and `secret: true` questions stay human-only on `answer`, while `secret: true` on `observe` is redacted!
    await owner.input('s:worker-high', 'run high risk + secret');
    await until(() => w.gw.hub.snapshot('s:worker-high').pendingRequests.length === 4, 3000);
    for (const r of w.gw.hub.snapshot('s:worker-high').pendingRequests) {
      expect(r.resolver?.kind).toBe('human');
    }
    await until(() => observerSeenTexts.length === 1, 3000);
    expect(observerSeenTexts[0]).toContain('[redacted secret question]');
    expect(observerSeenTexts[0]).not.toContain('TOP_SECRET_KEY_PROMPT');
    expect(observerSeenTexts[0]).not.toContain('Secret API key');

    // 3) Self-answering skipped at plan time AND refused at `resolve` (`self_resolution_forbidden`, CLI exit 77)
    await owner.input('s:worker-self', 'ask self');
    await until(() => w.gw.hub.snapshot('s:worker-self').pendingRequests.length === 1, 3000);
    expect(w.gw.hub.snapshot('s:worker-self').pendingRequests[0]!.resolver?.kind).toBe('human');
    await expect(
      selfClient.command({
        type: 'resolve',
        sessionKey: 's:worker-self',
        requestId: 'self-req-1',
        decision: { kind: 'answer', answers: { q0: 'self' } },
      } as ClientCommand),
    ).rejects.toMatchObject({ code: 'self_resolution_forbidden' });
    const selfCli = await cliAsSession(selfToken, [
      'answer',
      '--socket',
      socketPath,
      's:worker-self',
      'self-req-1',
      '--text',
      'self',
    ]);
    expect(selfCli.code).toBe(77);

    // 4) Archived/unavailable delegate session is skipped at plan time (`delegate_unavailable`) with zero wake, and isolated delegate refused at delivery
    await owner.archive('s:archived-del', true);
    const archivedPlan = await owner.rulesTest({
      event: 'question',
      sessionKey: 's:worker-unavail',
      requestKind: 'question',
      riskLevel: 'low',
    });
    expect(archivedPlan.plan.skipped).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'delegate_unavailable' })]),
    );
    await owner.input('s:worker-unavail', 'ask archived delegate');
    const unavailOpen = await untilAsync(async () => {
      const list = await owner.requestsList({ sessionKey: 's:worker-unavail' });
      return list.requests.find((r) => r.requestId === 'unavail-q-1' && r.waitState === 'open' && r.resolverKind === 'human') ?? false;
    }, 3000);
    expect(unavailOpen.resolverKind).toBe('human');
    expect(unavailOpen.history).toMatchObject([
      { kind: 'opened' }, { kind: 'passed_up', by: 's:archived-del', to: 'human', reason: 'delegate_unavailable' },
    ]);
    expect(w.gw.hub.log.read('s:archived-del', 0).some((e) => e.body.t === 'input.admitted')).toBe(false);

    (w.gw as unknown as { moduleSessionIsolated: Map<string, boolean> }).moduleSessionIsolated.set('s:deliv-isolated', true);
    await owner.input('s:worker-iso-del', 'ask isolated at delivery');
    await until(() => w.gw.hub.snapshot('s:worker-iso-del').pendingRequests.length === 1, 3000);
    expect(w.gw.hub.snapshot('s:worker-iso-del').pendingRequests[0]!.resolver?.kind).toBe('human');
    expect(w.gw.hub.log.read('s:deliv-isolated', 0).some((e) => e.body.t === 'input.admitted')).toBe(false);

    // Before `s:worker-guards` fires, verify `helperSeenPrompts` is still empty (high-risk, secret, self never woke helper).
    expect(helperSeenPrompts).toEqual([]);

    // 5) `allow_session` and `native` decisions refused (`decision_not_allowed`, CLI `--always` exits 65)
    await owner.input('s:worker-guards', 'test decision guards');
    await until(() => helperSeenPrompts.length === 1, 3000);
    await expect(
      helperClient.command({
        type: 'resolve',
        sessionKey: 's:worker-guards',
        requestId: 'guard-fc-1',
        decision: { kind: 'allow_session' },
      } as ClientCommand),
    ).rejects.toMatchObject({ code: 'decision_not_allowed' });
    await expect(
      helperClient.command({
        type: 'resolve',
        sessionKey: 's:worker-guards',
        requestId: 'guard-fc-1',
        decision: { kind: 'native', payload: { raw: true } },
      } as ClientCommand),
    ).rejects.toMatchObject({ code: 'decision_not_allowed' });
    const alwaysCli = await cliAsSession(helperToken, [
      'answer',
      '--socket',
      socketPath,
      's:worker-guards',
      'guard-fc-1',
      '--always',
    ]);
    expect(alwaysCli.code).toBe(65);

    // 6) `listen.next` puller (`claimBatch`) CANNOT steal a `kind: 'request'` item with `standing: 'answer'`!
    const enqAns = w.gw.listen.manager.enqueueRuleItem({
      target: 's:pull-check',
      expect: 'reply',
      from: 'rule:wide-helper',
      summary: 'Hosted answer item',
      body: 'Should not be claimed by listen.next',
      clientId: 'pull-guard-answer-1',
      meta: {
        ruleId: 'wide-helper',
        stepIndex: 0,
        inputId: 'pull-guard-answer-1',
        standing: 'answer',
      },
    });
    expect(enqAns.ok).toBe(true);
    const stolenBatch = w.gw.listen.manager.claimBatch('s:pull-check', 10);
    expect(stolenBatch.items).toHaveLength(0);
    expect(stolenBatch.remaining).toBe(1);
    if (enqAns.ok) w.gw.listen.dropPendingItem(enqAns.item.id);
  });

  it('Cycle detection (2-cycle, 3-cycle, live wait-graph mutual cycle, maxDelegationDepth), delegationChain propagation, and owner preemption #IR-4 #RQ-8 #WN-3 #RQ-1', async () => {
    let releaseBusy!: () => void;
    const busyBlocker = new Promise<void>((r) => {
      releaseBusy = r;
    });
    let busyStarted = false;
    let preemptClient!: LocalClient;

    const script: FakeTurnScript = async (t) => {
      const sk = sessionKeyOf(t);
      const text = promptTextOf(t);

      // 2-cycle: A -> B -> A
      if (sk === 's:cyc2-a' && text === 'start 2-cycle') {
        t.emit({ t: 'request.opened', requestId: 'c2-a', kind: 'question', title: 'A->B', risk: {}, questions: [{ id: 'q0', text: 'A?' }], allowedDecisions: ['answer', 'deny'], allowAlways: false, defaultDeny: false });
        await t.waitDecision('c2-a');
        return;
      }
      if (sk === 's:cyc2-b' && text.includes('Request ID: c2-a')) {
        expect(t.inputs[0]!.delegationChain).toEqual(['s:cyc2-a']);
        t.emit({ t: 'request.opened', requestId: 'c2-b', kind: 'question', title: 'B->A', risk: {}, questions: [{ id: 'q0', text: 'B?' }], allowedDecisions: ['answer', 'deny'], allowAlways: false, defaultDeny: false });
        await t.waitDecision('c2-b');
        return;
      }

      // 3-cycle: A -> B -> C -> B
      if (sk === 's:cyc3-a' && text === 'start 3-cycle') {
        t.emit({ t: 'request.opened', requestId: 'c3-a', kind: 'question', title: 'A3->B3', risk: {}, questions: [{ id: 'q0', text: 'A3?' }], allowedDecisions: ['answer', 'deny'], allowAlways: false, defaultDeny: false });
        await t.waitDecision('c3-a');
        return;
      }
      if (sk === 's:cyc3-b' && text.includes('Request ID: c3-a')) {
        expect(t.inputs[0]!.delegationChain).toEqual(['s:cyc3-a']);
        t.emit({ t: 'request.opened', requestId: 'c3-b', kind: 'question', title: 'B3->C3', risk: {}, questions: [{ id: 'q0', text: 'B3?' }], allowedDecisions: ['answer', 'deny'], allowAlways: false, defaultDeny: false });
        await t.waitDecision('c3-b');
        return;
      }
      if (sk === 's:cyc3-c' && text.includes('Request ID: c3-b')) {
        expect(t.inputs[0]!.delegationChain).toEqual(['s:cyc3-a', 's:cyc3-b']);
        t.emit({ t: 'request.opened', requestId: 'c3-c', kind: 'question', title: 'C3->B3', risk: {}, questions: [{ id: 'q0', text: 'C3?' }], allowedDecisions: ['answer', 'deny'], allowAlways: false, defaultDeny: false });
        await t.waitDecision('c3-c');
        return;
      }

      // Live wait-graph mutual cycle: M1 waits on M2, then independent turn on M2 tries M1
      if (sk === 's:mut-1' && text === 'start mut-1') {
        t.emit({ t: 'request.opened', requestId: 'mut-r1', kind: 'question', title: 'M1->M2', risk: {}, questions: [{ id: 'q0', text: 'M1?' }], allowedDecisions: ['answer', 'deny'], allowAlways: false, defaultDeny: false });
        await t.waitDecision('mut-r1');
        return;
      }
      if (sk === 's:mut-2' && text === 'start mut-2') {
        await until(() => w.gw.requestWait.hasPendingAgentPath('s:mut-1', 's:mut-2'), 3000);
        t.emit({ t: 'request.opened', requestId: 'mut-r2', kind: 'question', title: 'M2->M1', risk: {}, questions: [{ id: 'q0', text: 'M2?' }], allowedDecisions: ['answer', 'deny'], allowAlways: false, defaultDeny: false });
        await t.waitDecision('mut-r2');
        return;
      }

      // Depth limit: D1 -> D2 -> D3 (maxDelegationDepth = 2)
      if (sk === 's:dep-1' && text === 'start depth') {
        t.emit({ t: 'request.opened', requestId: 'dep-r1', kind: 'question', title: 'D1->D2', risk: {}, questions: [{ id: 'q0', text: 'D1?' }], allowedDecisions: ['answer', 'deny'], allowAlways: false, defaultDeny: false });
        await t.waitDecision('dep-r1');
        return;
      }
      if (sk === 's:dep-2' && text.includes('Request ID: dep-r1')) {
        expect(t.inputs[0]!.delegationChain).toEqual(['s:dep-1']);
        t.emit({ t: 'request.opened', requestId: 'dep-r2', kind: 'question', title: 'D2->D3', risk: {}, questions: [{ id: 'q0', text: 'D2?' }], allowedDecisions: ['answer', 'deny'], allowAlways: false, defaultDeny: false });
        await t.waitDecision('dep-r2');
        return;
      }

      // Owner preemption while delegate is busy (unstarted queued review input must be withdrawn)
      if (sk === 's:worker-preempt') {
        t.emit({ t: 'request.opened', requestId: 'preempt-1', kind: 'file_change', title: 'Preempt test', risk: { writes: true }, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: false });
        await t.waitDecision('preempt-1');
        return;
      }
      if (sk === 's:del-preempt') {
        if (text === 'hold busy') {
          busyStarted = true;
          await Promise.race([busyBlocker, new Promise<void>((r) => t.signal.addEventListener('abort', () => r(), { once: true }))]);
          t.emit({ t: 'text.snapshot', text: 'busy released', final: true }, { audience: 'answer' });
          return;
        }
        t.emit({ t: 'text.snapshot', text: 'UNEXPECTED_PREEMPT_REVIEW_RAN', final: true }, { audience: 'answer' });
      }
    };

    const w = await daemon({
      script,
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['fake:alice', 'local:me'], routes: [] }),
      },
      raw: {
        policy: {
          owners: ['fake:alice', 'local:me'],
          maxDelegationDepth: 4,
        },
        agents: { 'worker-agent': { harness: 'claude-code' } },
        defaultAgent: 'worker-agent',
        rules: [
          { id: 'c2-ab', on: ['question'], when: { sessions: ['s:cyc2-a'] }, steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:cyc2-b' }, standing: 'answer', timeout: '30s' }] },
          { id: 'c2-ba', on: ['question'], when: { sessions: ['s:cyc2-b'] }, steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:cyc2-a' }, standing: 'answer', timeout: '30s' }] },
          { id: 'c3-ab', on: ['question'], when: { sessions: ['s:cyc3-a'] }, steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:cyc3-b' }, standing: 'answer', timeout: '30s' }] },
          { id: 'c3-bc', on: ['question'], when: { sessions: ['s:cyc3-b'] }, steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:cyc3-c' }, standing: 'answer', timeout: '30s' }] },
          { id: 'c3-cb', on: ['question'], when: { sessions: ['s:cyc3-c'] }, steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:cyc3-b' }, standing: 'answer', timeout: '30s' }] },
          { id: 'mut-12', on: ['question'], when: { sessions: ['s:mut-1'] }, steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:mut-2' }, standing: 'answer', timeout: '30s' }] },
          { id: 'mut-21', on: ['question'], when: { sessions: ['s:mut-2'] }, steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:mut-1' }, standing: 'answer', timeout: '30s' }] },
          { id: 'pre-rule', on: ['approval'], when: { sessions: ['s:worker-preempt'], kinds: ['file_change'], maxRisk: 'medium' }, steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:del-preempt' }, standing: 'answer', timeout: '30s' }] },
        ],
      },
    });
    const owner = await w.client();
    for (const sk of ['s:cyc2-a', 's:cyc2-b', 's:cyc3-a', 's:cyc3-b', 's:cyc3-c', 's:mut-1', 's:mut-2', 's:worker-preempt', 's:del-preempt']) {
      await owner.createSession({ sessionKey: sk, agent: 'worker-agent' });
    }
    ({ client: preemptClient } = await connectSessionClient(w, 's:del-preempt', 'worker-agent'));

    // 2-cycle
    await owner.input('s:cyc2-a', 'start 2-cycle');
    await until(() => w.gw.hub.snapshot('s:cyc2-b').pendingRequests.length === 1, 4000);
    expect(w.gw.hub.snapshot('s:cyc2-b').pendingRequests[0]!.resolver?.kind).toBe('human');
    expect(
      w.gw.hub.log.read('s:cyc2-b', 0).some((e) => e.body.t === 'notice' && e.body.code === 'request_appointed_escalated' && e.body.message.includes('delegation_cycle')),
    ).toBe(true);

    // 3-cycle
    await owner.input('s:cyc3-a', 'start 3-cycle');
    await until(() => w.gw.hub.snapshot('s:cyc3-c').pendingRequests.length === 1, 4000);
    expect(w.gw.hub.snapshot('s:cyc3-c').pendingRequests[0]!.resolver?.kind).toBe('human');
    expect(
      w.gw.hub.log.read('s:cyc3-c', 0).some((e) => e.body.t === 'notice' && e.body.code === 'request_appointed_escalated' && e.body.message.includes('delegation_cycle')),
    ).toBe(true);

    // Live wait-graph mutual cycle
    await owner.input('s:mut-2', 'start mut-2');
    await owner.input('s:mut-1', 'start mut-1');
    await until(() => w.gw.hub.snapshot('s:mut-2').pendingRequests.length === 1, 4000);
    expect(w.gw.requestWait.hasPendingAgentPath('s:mut-1', 's:mut-2')).toBe(true);
    expect(w.gw.hub.snapshot('s:mut-2').pendingRequests[0]!.resolver?.kind).toBe('human');

    // Owner preemption on `pending_agent` request with queued review input
    await owner.input('s:del-preempt', 'hold busy');
    await until(() => busyStarted, 3000);
    await owner.input('s:worker-preempt', 'open preempt');
    await until(() => w.gw.hub.snapshot('s:worker-preempt').pendingRequests.length === 1, 3000);
    await until(() => w.gw.hub.log.read('s:del-preempt', 0).some((e) => e.body.t === 'input.admitted' && e.body.input?.inputId?.startsWith('rule:')), 3000);

    const waitBeforePreempt = w.gw.records.db
      .prepare('SELECT state, dispatch_id FROM request_wait_state WHERE session_key = ? AND request_id = ?')
      .get('s:worker-preempt', 'preempt-1') as { state: string; dispatch_id: string };
    expect(waitBeforePreempt.state).toBe('pending_agent');

    await owner.command({ type: 'resolve', sessionKey: 's:worker-preempt', requestId: 'preempt-1', decision: { kind: 'allow_once' } });
    await until(() => w.gw.hub.snapshot('s:worker-preempt').pendingRequests.length === 0, 3000);
    const dispAfterPreempt = (await owner.dispatched()).dispatches.find((d) => d.id === waitBeforePreempt.dispatch_id);
    expect(dispAfterPreempt?.state).toBe('cancelled');
    await expect(
      preemptClient.command({ type: 'resolve', sessionKey: 's:worker-preempt', requestId: 'preempt-1', decision: { kind: 'allow_once' } } as ClientCommand),
    ).rejects.toMatchObject({ code: 'grant_expired' });

    releaseBusy();
    await until(() => w.gw.hub.log.read('s:del-preempt', 0).some((e) => e.body.t === 'turn.completed'), 3000);
    await new Promise((r) => setTimeout(r, 80));
    const delPreemptLog = w.gw.hub.log.read('s:del-preempt', 0);
    expect(delPreemptLog.some((e) => e.body.t === 'input.cancelled')).toBe(true);
    expect(JSON.stringify(delPreemptLog)).not.toContain('UNEXPECTED_PREEMPT_REVIEW_RAN');

    // Separate daemon for `maxDelegationDepth = 2`
    const wDepth = await daemon({
      script,
      raw: {
        policy: { owners: ['fake:alice', 'local:me'], maxDelegationDepth: 2 },
        agents: { 'worker-agent': { harness: 'claude-code' } },
        defaultAgent: 'worker-agent',
        rules: [
          { id: 'dep-12', on: ['question'], when: { sessions: ['s:dep-1'] }, steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:dep-2' }, standing: 'answer', timeout: '30s' }] },
          { id: 'dep-23', on: ['question'], when: { sessions: ['s:dep-2'] }, steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:dep-3' }, standing: 'answer', timeout: '30s' }] },
        ],
      },
    });
    const ownerDepth = await wDepth.client();
    await ownerDepth.input('s:dep-1', 'start depth');
    await until(() => wDepth.gw.hub.snapshot('s:dep-2').pendingRequests.length === 1, 4000);
    expect(wDepth.gw.hub.snapshot('s:dep-2').pendingRequests[0]!.resolver?.kind).toBe('human');
    expect(
      wDepth.gw.hub.log.read('s:dep-2', 0).some((e) => e.body.t === 'notice' && e.body.code === 'request_appointed_escalated' && e.body.message.includes('delegation_depth_exceeded')),
    ).toBe(true);
    expect(wDepth.gw.hub.log.read('s:dep-3', 0)).toEqual([]);
  });

  it('Busy target timeout withdrawal (lane.take), offline remote away-gate timeout withdrawal, req.expiresAt clamping & already-expired, and rules.remove mid-grant revocation #IR-3 #IR-4 #RQ-8 #RQ-7', async () => {
    let releaseBusy!: () => void;
    const busyBlocker = new Promise<void>((r) => {
      releaseBusy = r;
    });
    let releaseRmBusy!: () => void;
    const rmBusyBlocker = new Promise<void>((r) => {
      releaseRmBusy = r;
    });
    let busyStarted = false;
    let rmBusyStarted = false;
    let remoteRanCount = 0;

    const availabilityListeners = new Set<(s: 'ready' | 'away') => void>();
    const awayAvailability: HarnessAvailability = {
      state: () => 'away',
      since: () => Date.now() - 1000,
      on: (cb) => {
        availabilityListeners.add(cb);
        return () => availabilityListeners.delete(cb);
      },
      awayNotice: () => 'remote box is offline',
    };

    const script: FakeTurnScript = async (t) => {
      const sk = sessionKeyOf(t);
      const text = promptTextOf(t);

      if (sk === 's:worker-busy-to') {
        t.emit({ t: 'request.opened', requestId: 'busy-to-1', kind: 'question', title: 'Busy timeout', risk: {}, questions: [{ id: 'q0', text: 'Q?' }], allowedDecisions: ['answer', 'deny'], allowAlways: false, defaultDeny: false });
        await t.waitDecision('busy-to-1');
        return;
      }
      if (sk === 's:worker-away-to') {
        t.emit({ t: 'request.opened', requestId: 'away-to-1', kind: 'question', title: 'Away timeout', risk: {}, questions: [{ id: 'q0', text: 'Q?' }], allowedDecisions: ['answer', 'deny'], allowAlways: false, defaultDeny: false });
        await t.waitDecision('away-to-1');
        return;
      }
      if (sk === 's:worker-exp-clamp') {
        t.emit({
          t: 'request.opened',
          requestId: 'exp-clamp-1',
          kind: 'question',
          title: 'Clamped expiry',
          risk: {},
          questions: [{ id: 'q0', text: 'Q?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
          expiresAt: Date.now() + 700,
        });
        await t.waitDecision('exp-clamp-1');
        return;
      }
      if (sk === 's:worker-exp-past') {
        t.emit({
          t: 'request.opened',
          requestId: 'exp-past-1',
          kind: 'question',
          title: 'Already expired',
          risk: {},
          questions: [{ id: 'q0', text: 'Q?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
          expiresAt: Date.now() - 100,
        });
        await t.waitDecision('exp-past-1');
        return;
      }
      if (sk === 's:worker-rm') {
        t.emit({ t: 'request.opened', requestId: 'rm-mid-1', kind: 'question', title: 'Mid-grant rule remove', risk: {}, questions: [{ id: 'q0', text: 'Q?' }], allowedDecisions: ['answer', 'deny'], allowAlways: false, defaultDeny: false });
        await t.waitDecision('rm-mid-1');
        return;
      }
      if (sk === 's:del-busy') {
        if (text === 'hold busy') {
          busyStarted = true;
          await Promise.race([busyBlocker, new Promise<void>((r) => t.signal.addEventListener('abort', () => r(), { once: true }))]);
          t.emit({ t: 'text.snapshot', text: 'released', final: true }, { audience: 'answer' });
          return;
        }
        t.emit({ t: 'text.snapshot', text: 'UNEXPECTED_BUSY_REVIEW_RAN', final: true }, { audience: 'answer' });
        return;
      }
      if (sk === 's:del-remote') {
        remoteRanCount++;
        t.emit({ t: 'text.snapshot', text: 'UNEXPECTED_REMOTE_AWAY_RAN', final: true }, { audience: 'answer' });
        return;
      }
      if (sk === 's:del-clamp' || sk === 's:del-past') {
        await new Promise<void>((r) => t.signal.addEventListener('abort', () => r(), { once: true }));
        return;
      }
      if (sk === 's:del-rm') {
        if (text === 'hold rm busy') {
          rmBusyStarted = true;
          await Promise.race([rmBusyBlocker, new Promise<void>((r) => t.signal.addEventListener('abort', () => r(), { once: true }))]);
          t.emit({ t: 'text.snapshot', text: 'rm busy released', final: true }, { audience: 'answer' });
          return;
        }
        t.emit({ t: 'text.snapshot', text: 'UNEXPECTED_RM_REVIEW_RAN', final: true }, { audience: 'answer' });
      }
    };

    const dir = tmp();
    const fake = new FakeHarness(script);
    const { Gateway, resolveConfig } = await import('../src/defaults.js');
    const baseCfg = resolveConfig(
      {
        dataDir: dir,
        cwd: dir,
        policy: { owners: ['fake:alice', 'local:me'] },
        local: { principal: 'me' },
        harnesses: {
          localcc: { use: 'claude-code' },
          remotecc: { use: 'claude-code' },
        },
        agents: {
          'worker-agent': { harness: 'localcc' },
          'helper-agent': { harness: 'localcc' },
          'remote-helper': { harness: 'remotecc' },
        },
        defaultAgent: 'worker-agent',
        rules: [
          { id: 'r-busy', on: ['question'], when: { sessions: ['s:worker-busy-to'] }, steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:del-busy' }, standing: 'answer', timeout: '5s' }] },
          { id: 'r-away', on: ['question'], when: { sessions: ['s:worker-away-to'] }, steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:del-remote' }, standing: 'answer', timeout: '5s' }] },
          { id: 'r-clamp', on: ['question'], when: { sessions: ['s:worker-exp-clamp'] }, steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:del-clamp' }, standing: 'answer', timeout: '30s' }] },
          { id: 'r-past', on: ['question'], when: { sessions: ['s:worker-exp-past'] }, steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:del-past' }, standing: 'answer', timeout: '30s' }] },
          { id: 'r-rm', on: ['question'], when: { sessions: ['s:worker-rm'] }, steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:del-rm' }, standing: 'answer', timeout: '30s' }] },
        ],
      },
      { env: {}, baseDir: dir, cwd: dir },
    );
    const config = { ...baseCfg, socketPath: `${dir}/aio.sock` };
    const gw = await Gateway.start({
      config,
      buildHarness: (inst) => {
        if (inst.name === 'remotecc') {
          const remoteInner: HarnessAdapter = {
            id: fake.id,
            probe: () => fake.probe(),
            open: (args) => fake.open(args),
            availabilityOf: () => awayAvailability,
          };
          return new InstanceHarness(inst, remoteInner);
        }
        return new InstanceHarness(inst, fake);
      },
      channels: [{ adapter: new FakeChannel('fake') }],
      logger: () => {},
    });
    cleanups.push(() => gw.stop());

    const owner = await LocalClient.connect(config.socketPath);
    cleanups.push(() => owner.close());
    for (const [sk, ag] of [
      ['s:worker-busy-to', 'worker-agent'],
      ['s:worker-away-to', 'worker-agent'],
      ['s:worker-exp-clamp', 'worker-agent'],
      ['s:worker-exp-past', 'worker-agent'],
      ['s:worker-rm', 'worker-agent'],
      ['s:del-busy', 'helper-agent'],
      ['s:del-remote', 'remote-helper'],
      ['s:del-clamp', 'helper-agent'],
      ['s:del-past', 'helper-agent'],
      ['s:del-rm', 'helper-agent'],
    ] as const) {
      await owner.createSession({ sessionKey: sk, agent: ag });
    }
    const { client: rmDelClient } = await (async () => {
      const minted = gw.sessionTokens.mint({ hostId: 'h_aaaaaaaaaaaaaaaa', sessionKey: 's:del-rm', agent: 'helper-agent', machineId: null, bid: null });
      const client = await LocalClient.connect(config.socketPath, { token: minted.token });
      cleanups.push(() => client.close());
      return { client };
    })();

    // 1) Already-expired `req.expiresAt` expires immediately without waking `s:del-past`!
    await owner.input('s:worker-exp-past', 'expired');
    await until(() => ((gw.hub.log.read('s:worker-exp-past', 0).some((e) => e.body.t === 'request.resolved' && e.body.reason === 'expired_parked'))), 3000);
    expect(gw.hub.log.read('s:del-past', 0).some((e) => e.body.t === 'input.admitted' || e.body.t === 'turn.started')).toBe(false);

    // 2) `req.expiresAt` clamps `agent_deadline_at` (~700ms < 30s)
    const clampStart = Date.now();
    await owner.input('s:worker-exp-clamp', 'clamp');
    await until(() => gw.hub.log.read('s:worker-exp-clamp', 0).some((e) => e.body.t === 'request.resolved' && e.body.reason === 'expired_parked'), 3000);
    expect(Date.now() - clampStart).toBeLessThan(2500);

    // 3) `rules.remove` mid-grant immediately revokes grant, withdraws unstarted queued input, settles DispatchStore, and escalates to human (`rule_revoked`)
    await owner.input('s:del-rm', 'hold rm busy');
    await until(() => rmBusyStarted, 3000);
    await owner.input('s:worker-rm', 'mid grant remove');
    await until(() => gw.hub.log.read('s:del-rm', 0).some((e) => e.body.t === 'input.admitted' && e.body.input?.inputId?.startsWith('rule:')), 3000);
    const rmWaitBefore = gw.records.db
      .prepare('SELECT state, dispatch_id FROM request_wait_state WHERE session_key = ? AND request_id = ?')
      .get('s:worker-rm', 'rm-mid-1') as { state: string; dispatch_id: string };
    expect(rmWaitBefore.state).toBe('pending_agent');

    const rmRes = await owner.rulesRemove('r-rm');
    expect(rmRes.removed).toBe(true);
    const escRm = await untilAsync(async () => {
      const list = await owner.requestsList({ sessionKey: 's:worker-rm' });
      return list.requests.find((r) => r.requestId === 'rm-mid-1' && r.waitState === 'open' && r.resolverKind === 'human') ?? false;
    }, 3000);
    expect(escRm.passUp?.reason).toBe('rule_revoked');
    const rmDisp = (await owner.dispatched()).dispatches.find((d) => d.id === rmWaitBefore.dispatch_id);
    expect(rmDisp?.state).toBe('cancelled');
    await expect(
      rmDelClient.command({ type: 'resolve', sessionKey: 's:worker-rm', requestId: 'rm-mid-1', decision: { kind: 'allow_once' } } as ClientCommand),
    ).rejects.toMatchObject({ code: 'grant_expired' });
    releaseRmBusy();
    await until(() => gw.hub.log.read('s:del-rm', 0).some((e) => e.body.t === 'turn.completed'), 3000);
    await new Promise((r) => setTimeout(r, 60));
    const rmDelLog = gw.hub.log.read('s:del-rm', 0);
    expect(rmDelLog.some((e) => e.body.t === 'input.cancelled')).toBe(true);
    expect(JSON.stringify(rmDelLog)).not.toContain('UNEXPECTED_RM_REVIEW_RAN');

    // 4) Run busy-queued timeout and offline-remote away-gate timeout concurrently (~5s)
    await owner.input('s:del-busy', 'hold busy');
    await until(() => busyStarted, 3000);
    await owner.input('s:worker-busy-to', 'go busy to');
    await owner.input('s:worker-away-to', 'go away to');

    // Confirm remote away target queued the rule input & stayed held by the away gate (`executor_away`, no turn started).
    await until(() => gw.hub.log.read('s:del-remote', 0).some((e) => e.body.t === 'input.admitted'), 3000);
    expect(remoteRanCount).toBe(0);

    const [busyEsc, awayEsc] = await Promise.all([
      untilAsync(async () => {
        const list = await owner.requestsList({ sessionKey: 's:worker-busy-to' });
        return list.requests.find((r) => r.requestId === 'busy-to-1' && r.waitState === 'open' && r.resolverKind === 'human') ?? false;
      }, 9000),
      untilAsync(async () => {
        const list = await owner.requestsList({ sessionKey: 's:worker-away-to' });
        return list.requests.find((r) => r.requestId === 'away-to-1' && r.waitState === 'open' && r.resolverKind === 'human') ?? false;
      }, 9000),
    ]);
    expect(busyEsc.passUp?.reason).toBe('agent_timeout');
    expect(awayEsc.passUp?.reason).toBe('agent_timeout');

    // Both queued inputs were withdrawn via `lane.take(..., 'withdrawn')`!
    expect(gw.hub.log.read('s:del-remote', 0).some((e) => e.body.t === 'input.cancelled')).toBe(true);
    expect(remoteRanCount).toBe(0);

    releaseBusy();
    await until(() => gw.hub.log.read('s:del-busy', 0).some((e) => e.body.t === 'turn.completed'), 3000);
    await new Promise((r) => setTimeout(r, 80));
    const busyLog = gw.hub.log.read('s:del-busy', 0);
    expect(busyLog.some((e) => e.body.t === 'input.cancelled')).toBe(true);
    expect(JSON.stringify(busyLog)).not.toContain('UNEXPECTED_BUSY_REVIEW_RAN');
  }, 15_000);

  it('Honest overturn (overturned, overturned_interrupted, post_hoc_correction_only + revokeRule), callouts.resolve { kind: agent } compat, and two-slot handover #IR-4 #IR-5 #RQ-8 #RS-7 #TS-7', async () => {
    const workerInputsSeen: Array<{ sk: string; text: string }> = [];
    let intItemActive = false;
    let intTurnAborted = false;
    let helperClient!: LocalClient;
    let calloutDelClient!: LocalClient;
    let hoStarted = false;
    let calloutMode: 'valid' | 'invalid' = 'valid';
    let calloutDelCount = 0;

    const script: FakeTurnScript = async (t) => {
      const sk = sessionKeyOf(t);
      const text = promptTextOf(t);

      if (sk.startsWith('s:w-')) {
        workerInputsSeen.push({ sk, text });

        if (sk === 's:w-deny' && text === 'start deny') {
          t.emit({ t: 'request.opened', requestId: 'ov-deny', kind: 'file_change', title: 'Update app.json', risk: { writes: true }, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: false });
          const d = await t.waitDecision('ov-deny');
          t.emit({ t: 'text.snapshot', text: `got ${d.kind}`, final: true }, { audience: 'answer' });
          return;
        }

        if (sk === 's:w-int' && text === 'start interrupted') {
          t.emit({ t: 'request.opened', requestId: 'ov-int', kind: 'tool_approval', title: 'Run slow build', risk: { writes: false }, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: false });
          await t.waitDecision('ov-int');
          t.emit({ t: 'item.started', item: { id: 'it-cmd-1', type: 'command', title: 'Running build' } });
          intItemActive = true;
          await new Promise<void>((r) => {
            t.signal.addEventListener(
              'abort',
              () => {
                intTurnAborted = true;
                r();
              },
              { once: true },
            );
          });
          return;
        }

        if (sk === 's:w-post' && text === 'start post-hoc') {
          t.emit({ t: 'request.opened', requestId: 'ov-post', kind: 'file_change', title: 'Patch styles.css', risk: { writes: true }, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: false });
          await t.waitDecision('ov-post');
          t.emit({ t: 'item.completed', item: { id: 'it-fc-1', type: 'file_change', title: 'Patch styles.css', status: 'completed' } });
          t.emit({ t: 'text.snapshot', text: 'patched', final: true }, { audience: 'answer' });
          return;
        }

        if (sk === 's:w-callout') {
          const reqId = text.includes('second') ? 'co-req-2' : 'co-req-1';
          t.emit({ t: 'request.opened', requestId: reqId, kind: 'question', title: `Callout ${reqId}`, risk: {}, questions: [{ id: 'q0', text: 'OK?' }], allowedDecisions: ['answer', 'deny'], allowAlways: false, defaultDeny: false });
          await t.waitDecision(reqId);
          t.emit({ t: 'text.snapshot', text: `callout ${reqId}`, final: true }, { audience: 'answer' });
          return;
        }

        if (sk === 's:w-ho') {
          t.emit({ t: 'request.opened', requestId: 'ho-req-1', kind: 'file_change', title: 'Handover edit', risk: { writes: true }, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: false });
          await t.waitDecision('ho-req-1');
          return;
        }

        t.emit({ t: 'text.snapshot', text: `ack ${text}`, final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:helper') {
        if (text.includes('Request ID: ov-deny')) {
          await helperClient.command({ type: 'resolve', sessionKey: 's:w-deny', requestId: 'ov-deny', decision: { kind: 'deny', message: 'Wait' }, note: 'Conservative deny' } as ClientCommand);
        } else if (text.includes('Request ID: ov-int')) {
          await helperClient.command({ type: 'resolve', sessionKey: 's:w-int', requestId: 'ov-int', decision: { kind: 'allow_once' }, note: 'Safe read cmd' } as ClientCommand);
        } else if (text.includes('Request ID: ov-post')) {
          await helperClient.command({ type: 'resolve', sessionKey: 's:w-post', requestId: 'ov-post', decision: { kind: 'allow_once' }, note: 'Safe CSS edit' } as ClientCommand);
        }
        t.emit({ t: 'text.snapshot', text: 'reviewed', final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:del-callout') {
        calloutDelCount++;
        await calloutDelClient.command({
          type: 'resolve',
          sessionKey: 's:w-callout',
          requestId: 'co-req-1',
          decision: { kind: 'answer', answers: { q0: 'via-callout' } },
        } as ClientCommand);
        t.emit({ t: 'text.snapshot', text: 'callout answered', final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:del-ho') {
        hoStarted = true;
        await new Promise<void>((r) => t.signal.addEventListener('abort', () => r(), { once: true }));
      }
    };

    const dir = tmp();
    const w = await daemon({
      dir,
      script,
      single: true,
      declares: { adopts: true, detach: async () => {} },
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['fake:alice', 'local:me'], routes: [] }),
      },
      raw: {
        policy: { owners: ['fake:alice', 'local:me'] },
        agents: { 'worker-agent': { harness: 'claude-code' }, 'helper-agent': { harness: 'claude-code' } },
        defaultAgent: 'worker-agent',
        rules: [
          {
            id: 'rule-overturn',
            on: ['request'],
            when: { sessions: ['s:w-deny', 's:w-int', 's:w-post'], kinds: ['tool_approval', 'file_change'], maxRisk: 'medium' },
            steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:helper' }, standing: 'answer', timeout: '30s' }],
          },
          {
            id: 'rule-callout',
            on: ['question'],
            when: { sessions: ['s:w-callout'], kinds: ['question'], maxRisk: 'low' },
            steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:del-callout' }, standing: 'answer', timeout: '30s' }],
          },
          {
            id: 'rule-ho',
            on: ['approval'],
            when: { sessions: ['s:w-ho'], kinds: ['file_change'], maxRisk: 'medium' },
            steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:del-ho' }, standing: 'answer', timeout: '60s' }],
          },
        ],
      },
    });

    const owner = await w.client();
    for (const [sk, ag] of [
      ['s:w-deny', 'worker-agent'],
      ['s:w-int', 'worker-agent'],
      ['s:w-post', 'worker-agent'],
      ['s:w-callout', 'worker-agent'],
      ['s:w-ho', 'worker-agent'],
      ['s:helper', 'helper-agent'],
      ['s:del-callout', 'helper-agent'],
      ['s:del-ho', 'helper-agent'],
    ] as const) {
      await owner.createSession({ sessionKey: sk, agent: ag });
    }
    ({ client: helperClient } = await connectSessionClient(w, 's:helper', 'helper-agent'));
    ({ client: calloutDelClient } = await connectSessionClient(w, 's:del-callout', 'helper-agent'));

    // 1) Overturn `deny` -> `'overturned'` + follow-up approval input
    await owner.input('s:w-deny', 'start deny');
    await until(() => w.gw.hub.log.read('s:w-deny', 0).some((e) => e.body.t === 'turn.completed'), 4000);
    const ovDeny = await owner.requestsOverturn({
      sessionKey: 's:w-deny',
      requestId: 'ov-deny',
      decision: { kind: 'allow_once' },
      note: 'Proceed with app.json',
    });
    expect(ovDeny.overturnStatus).toBe('overturned');
    await until(() => workerInputsSeen.some((x) => x.sk === 's:w-deny' && x.text.includes('authorized to proceed')), 4000);

    // 2) Overturn active `allow_once` with in-flight item -> `'overturned_interrupted'` + `interrupted: true`
    await owner.input('s:w-int', 'start interrupted');
    await until(() => intItemActive, 4000);
    const ovInt = await owner.requestsOverturn({
      sessionKey: 's:w-int',
      requestId: 'ov-int',
      decision: { kind: 'deny', message: 'Stop slow build' },
      note: 'Aborting build',
    });
    expect(ovInt).toMatchObject({
      overturnStatus: 'overturned_interrupted',
      interrupted: true,
    });
    await until(() => intTurnAborted, 4000);

    // 3) Overturn completed `allow_once` with `revokeRule: true` -> `'post_hoc_correction_only'` + rule revoked
    await owner.input('s:w-post', 'start post-hoc');
    await until(() => w.gw.hub.log.read('s:w-post', 0).some((e) => e.body.t === 'turn.completed'), 4000);
    const ovPost = await owner.requestsOverturn({
      sessionKey: 's:w-post',
      requestId: 'ov-post',
      note: 'Revert styles.css',
      revokeRule: true,
    });
    expect(ovPost).toMatchObject({
      overturnStatus: 'post_hoc_correction_only',
      appointmentRevoked: true,
    });
    expect((await owner.rulesList()).rules.some((r) => r.id === 'rule-overturn')).toBe(false);

    // 4) `callouts.resolve` `{ kind: 'agent', ... }` compat: valid passes through `IoRuleEngine`, invalid falls back to human
    const h = await w.host({ callouts: ['resolve'] });
    h.onRequest('policy', () => {
      if (calloutMode === 'valid') {
        return {
          kind: 'agent',
          sessionKey: 's:del-callout',
          appointedBy: 'chat-channel:alice',
          appointmentId: 'rule-callout',
          ruleId: 'rule-callout',
          timeoutMs: 10_000,
          kinds: ['question'],
          maxRisk: 'low',
        };
      }
      return {
        kind: 'agent',
        sessionKey: 's:del-callout',
        appointedBy: 'chat-channel:alice',
        appointmentId: 'nonexistent-rule',
        ruleId: 'nonexistent-rule',
        timeoutMs: 10_000,
        kinds: ['question'],
        maxRisk: 'low',
      };
    });

    await owner.input('s:w-callout', 'first');
    await until(() => w.gw.hub.log.read('s:w-callout', 0).some((e) => e.body.t === 'turn.completed'), 4000);
    expect(calloutDelCount).toBe(1);

    calloutMode = 'invalid';
    await owner.input('s:w-callout', 'second');
    await until(() => w.gw.hub.snapshot('s:w-callout').pendingRequests.some((r) => r.requestId === 'co-req-2'), 4000);
    expect(w.gw.hub.snapshot('s:w-callout').pendingRequests[0]!.resolver?.kind).toBe('human');
    expect(calloutDelCount).toBe(1);
    await owner.command({ type: 'resolve', sessionKey: 's:w-callout', requestId: 'co-req-2', decision: { kind: 'answer', answers: { q0: 'human' } } });
    h.close();
    await until(() => w.gw.host.hostPeer() === undefined, 3000);

    // 5) Two-slot handover (`Gateway.stop({ handover: true })`) passes on active `pending_agent` requests (`host_handover`)
    await owner.input('s:w-ho', 'start handover');
    await until(() => hoStarted, 4000);
    expect((await owner.requestsList({ sessionKey: 's:w-ho' })).requests[0]).toMatchObject({
      requestId: 'ho-req-1',
      waitState: 'pending_agent',
      resolverKind: 'agent',
    });

    const stopRes = await w.gw.stop({ handover: true });
    expect(stopRes.clean).toBe(true);

    const log = new SqliteSessionLog({ path: w.config.logPath });
    try {
      const opened = log
        .read('s:w-ho', 0)
        .filter((e) => e.body.t === 'request.opened')
        .map((e) => e.body as BodyOf<'request.opened'>);
      expect(opened).toHaveLength(2);
      expect(opened[0]!.resolver?.kind).toBe('agent');
      expect(opened[1]!.resolver?.kind).toBe('human');
      if (opened[1]!.resolver?.kind === 'human') {
        expect(opened[1]!.resolver.note).toContain('host_handover');
      }
      const row = log.db
        .prepare('SELECT state, pass_up_reason FROM request_wait_state WHERE session_key = ? AND request_id = ?')
        .get('s:w-ho', 'ho-req-1') as { state: string; pass_up_reason: string | null };
      expect(row).toEqual({ state: 'open', pass_up_reason: 'host_handover' });
    } finally {
      log.close();
    }
  });

  it('regressions: Lane.resolveCommand grant/turnKey guard, RS-7 adopting restart, delayed/lazy agent observe, archived fallback, callout minRisk/on, reused requestId, and CLI --revoke-rule #IR-2 #IR-3 #IR-4 #IR-5 #RQ-1 #RQ-6 #RQ-8 #RS-7 #WN-3', async () => {
    const dir = tmp();
    const observedEvents: Array<{ sk: string; text: string }> = [];
    let healthyFallbackAnswered = 0;
    let calloutAnswered = 0;
    let turnNum = 0;
    let helperClient!: LocalClient;

    const script: FakeTurnScript = async (t) => {
      const sk = sessionKeyOf(t);
      const text = promptTextOf(t);

      if (sk === 's:w-reused') {
        turnNum++;
        t.emit({
          t: 'request.opened',
          requestId: 'reused-1',
          kind: 'question',
          title: `Turn ${turnNum} question`,
          risk: {},
          questions: [{ id: 'q0', text: `Turn ${turnNum}?` }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        const d = await t.waitDecision('reused-1');
        t.emit({ t: 'text.snapshot', text: `turn-${turnNum}:${JSON.stringify(d)}`, final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:w-arch-fb') {
        t.emit({
          t: 'request.opened',
          requestId: 'arch-fb-1',
          kind: 'question',
          title: 'Fallback from archived delegate',
          risk: {},
          questions: [{ id: 'q0', text: 'Ok?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision('arch-fb-1');
        t.emit({ t: 'text.snapshot', text: 'fb-done', final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:w-obs-delay') {
        const reqId = text.includes('cancel-early') ? 'obs-early-1' : 'obs-delay-1';
        t.emit({
          t: 'request.opened',
          requestId: reqId,
          kind: 'question',
          title: `Observe ${reqId}`,
          risk: {},
          questions: [{ id: 'q0', text: 'Wait?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision(reqId);
        t.emit({ t: 'text.snapshot', text: `done-${reqId}`, final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:w-co-risk') {
        t.emit({
          t: 'request.opened',
          requestId: text.includes('approval-only') ? 'co-q-on' : 'co-q-minrisk',
          kind: 'question',
          title: 'Low-risk question for callout check',
          risk: {},
          questions: [{ id: 'q0', text: 'Pick?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision(text.includes('approval-only') ? 'co-q-on' : 'co-q-minrisk');
        t.emit({ t: 'text.snapshot', text: 'co-done', final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:w-adopt') {
        t.emit({
          t: 'request.opened',
          requestId: 'adopt-agent-1',
          kind: 'question',
          title: 'Pending across adopting restart',
          risk: {},
          questions: [{ id: 'q0', text: 'Still here?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision('adopt-agent-1');
        t.emit({ t: 'text.snapshot', text: 'adopt-done', final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:del-reused') {
        const m = text.match(/Turn (\d) question/);
        const label = m ? `ans-turn-${m[1]}` : 'ans';
        await helperClient.command({
          type: 'resolve',
          sessionKey: 's:w-reused',
          requestId: 'reused-1',
          decision: { kind: 'answer', answers: { q0: label } },
          note: `Answered ${label}`,
        } as ClientCommand);
        t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:del-healthy') {
        healthyFallbackAnswered++;
        const tok = w.gw.sessionTokens.mint({ hostId: 'h_aaaaaaaaaaaaaaaa', sessionKey: 's:del-healthy', agent: 'helper-agent', machineId: null, bid: null });
        const cl = await LocalClient.connect(w.config.socketPath, { token: tok.token });
        try {
          await cl.command({
            type: 'resolve',
            sessionKey: 's:w-arch-fb',
            requestId: 'arch-fb-1',
            decision: { kind: 'answer', answers: { q0: 'healthy-answered' } },
          } as ClientCommand);
        } finally {
          cl.close();
        }
        t.emit({ t: 'text.snapshot', text: 'healthy-ok', final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:del-co') {
        calloutAnswered++;
        t.emit({ t: 'text.snapshot', text: 'co-del', final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:del-adopt') {
        await new Promise<void>((r) => t.signal.addEventListener('abort', () => r(), { once: true }));
        return;
      }

      if (sk === 's:lazy-observer') {
        observedEvents.push({ sk, text });
        t.emit({ t: 'text.snapshot', text: 'observed', final: true }, { audience: 'answer' });
      }
    };

    const w = await daemon({
      dir,
      script,
      raw: {
        policy: { owners: ['fake:alice', 'local:me'] },
        agents: {
          'worker-agent': { harness: 'claude-code' },
          'helper-agent': { harness: 'claude-code' },
        },
        defaultAgent: 'worker-agent',
        rules: [
          {
            id: 'rule-reused',
            on: ['question'],
            when: { sessions: ['s:w-reused'] },
            steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:del-reused' }, standing: 'answer', timeout: '10s' }],
          },
          {
            id: 'rule-arch-high',
            priority: 10,
            on: ['question'],
            when: { sessions: ['s:w-arch-fb'] },
            steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:del-archived' }, standing: 'answer', timeout: '10s' }],
          },
          {
            id: 'rule-arch-low',
            priority: 1,
            on: ['question'],
            when: { sessions: ['s:w-arch-fb'] },
            steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:del-healthy' }, standing: 'answer', timeout: '10s' }],
          },
          {
            id: 'rule-obs-delay',
            on: ['question'],
            when: { sessions: ['s:w-obs-delay'] },
            steps: [
              { after: '0s', target: { kind: 'inbox' }, standing: 'answer' },
              { after: '300ms', target: { kind: 'agent', sessionKey: 's:lazy-observer' }, standing: 'observe' },
            ],
          },
          {
            id: 'rule-co-minrisk',
            on: ['question'],
            when: { sessions: ['s:w-co-risk'], minRisk: 'medium', maxRisk: 'medium' },
            steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:del-co' }, standing: 'answer', timeout: '10s' }],
          },
          {
            id: 'rule-co-approval-only',
            on: ['approval'],
            when: { sessions: ['s:w-co-risk'], maxRisk: 'low' },
            steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:del-co' }, standing: 'answer', timeout: '10s' }],
          },
          {
            id: 'rule-adopt',
            on: ['question'],
            when: { sessions: ['s:w-adopt'] },
            steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:del-adopt' }, standing: 'answer', timeout: '30s' }],
          },
        ],
      },
    });

    const owner = await w.client();
    for (const [sk, ag] of [
      ['s:w-reused', 'worker-agent'],
      ['s:del-reused', 'helper-agent'],
      ['s:w-arch-fb', 'worker-agent'],
      ['s:del-archived', 'helper-agent'],
      ['s:del-healthy', 'helper-agent'],
      ['s:w-obs-delay', 'worker-agent'],
      ['s:w-co-risk', 'worker-agent'],
      ['s:del-co', 'helper-agent'],
      ['s:w-adopt', 'worker-agent'],
      ['s:del-adopt', 'helper-agent'],
    ] as const) {
      await owner.createSession({ sessionKey: sk, agent: ag });
    }
    // Deliberately do NOT create `s:lazy-observer` ahead of time — tests P1-4 lazy wake for un-opened hosted session!
    helperClient = (await connectSessionClient(w, 's:del-reused', 'helper-agent')).client;

    // 1) Reused requestId ("reused-1") across Turn 1 and Turn 2 (`turnKey` grant & audit isolation) + CLI `--revoke-rule`
    await owner.input('s:w-reused', 'turn 1');
    await until(() => w.gw.hub.log.read('s:w-reused', 0).filter((e) => e.body.t === 'turn.completed').length === 1, 5000);
    await owner.input('s:w-reused', 'turn 2');
    await until(() => w.gw.hub.log.read('s:w-reused', 0).filter((e) => e.body.t === 'turn.completed').length === 2, 5000);
    const reusedDecisions = (await owner.requestsAppointedList({ sessionKey: 's:w-reused' })).decisions;
    expect(reusedDecisions).toHaveLength(2);
    expect(new Set(reusedDecisions.map((d) => d.turnId)).size).toBe(2);

    const ovCli = await cli([
      'requests',
      'overturn',
      's:w-reused',
      'reused-1',
      '--socket',
      w.config.socketPath,
      '--note',
      'Revoking via CLI flag',
      '--revoke-rule',
      '--json',
    ]);
    expect(ovCli.code).toBe(0);
    expect(JSON.parse(ovCli.out)).toMatchObject({
      overturnStatus: 'overturned',
      appointmentRevoked: true,
    });
    expect((await owner.rulesList()).rules.some((r) => r.id === 'rule-reused')).toBe(false);

    // 2) Plan-time fallback from archived delegate (`s:del-archived`) to lower-precedence healthy delegate (`s:del-healthy`) (P1-5)
    await owner.archive('s:del-archived', true);
    await owner.input('s:w-arch-fb', 'go fallback');
    await until(() => w.gw.hub.log.read('s:w-arch-fb', 0).some((e) => e.body.t === 'turn.completed'), 5000);
    expect(healthyFallbackAnswered).toBe(1);

    // 3) Delayed `agent` `observe` step (`after: 300ms`) lazily wakes un-opened hosted session `s:lazy-observer` (P1-3 & P1-4),
    //    and answering before 300ms cancels the delayed observe step!
    await owner.input('s:w-obs-delay', 'wait for delayed observe');
    await until(() => observedEvents.some((x) => x.text.includes('obs-delay-1')), 4000);
    expect(observedEvents.filter((x) => x.text.includes('obs-delay-1'))).toHaveLength(1);
    // Also test P0-1 directly: Lane.resolveRequest with `byOverride: { kind: 'agent' }` MUST reject settling a human-waiting request!
    const obsLane = w.gw.lanes.get('s:w-obs-delay')!;
    const badLaneRes = await obsLane.resolveRequest(
      'obs-delay-1',
      { kind: 'answer', answers: { q0: 'hijack' } },
      { kind: 'agent', principal: { id: 'session:s:del-reused', labels: ['agent'] }, evidence: 'device_only', via: 'rule:r', adapter: 'rule' },
      { byOverride: { kind: 'agent', id: 'agent:helper-agent', where: 'rule:r', ruleId: 'r' }, expectedTurnKey: 'wrong-turn' },
    );
    expect(badLaneRes).toMatchObject({ ok: false, reason: 'grant_expired' });
    await owner.command({ type: 'resolve', sessionKey: 's:w-obs-delay', requestId: 'obs-delay-1', decision: { kind: 'answer', answers: { q0: 'ok' } } });
    await until(() => w.gw.hub.log.read('s:w-obs-delay', 0).filter((e) => e.body.t === 'turn.completed').length === 1, 3000);

    // Early answer before 300ms cancels delayed observe step completely!
    await owner.input('s:w-obs-delay', 'cancel-early');
    await until(() => w.gw.hub.snapshot('s:w-obs-delay').pendingRequests.some((r) => r.requestId === 'obs-early-1'), 3000);
    await owner.command({ type: 'resolve', sessionKey: 's:w-obs-delay', requestId: 'obs-early-1', decision: { kind: 'answer', answers: { q0: 'fast' } } });
    await new Promise((r) => setTimeout(r, 450));
    expect(observedEvents.some((x) => x.text.includes('obs-early-1'))).toBe(false);

    // 4) `validateHostAgentResolver` enforces `minRisk` and `rule.on` (P1-6)
    const h = await w.host({ callouts: ['resolve'] });
    let coRuleId = 'rule-co-minrisk';
    h.onRequest('policy', () => ({
      kind: 'agent',
      sessionKey: 's:del-co',
      appointedBy: 'fake:alice',
      appointmentId: coRuleId,
      ruleId: coRuleId,
      timeoutMs: 10_000,
      kinds: ['question'],
      maxRisk: 'medium',
    }));
    await owner.input('s:w-co-risk', 'check minrisk');
    await until(() => w.gw.hub.snapshot('s:w-co-risk').pendingRequests.some((r) => r.requestId === 'co-q-minrisk'), 3000);
    expect(w.gw.hub.snapshot('s:w-co-risk').pendingRequests[0]!.resolver?.kind).toBe('human');
    await owner.command({ type: 'resolve', sessionKey: 's:w-co-risk', requestId: 'co-q-minrisk', decision: { kind: 'answer', answers: { q0: 'h' } } });
    await until(() => w.gw.hub.log.read('s:w-co-risk', 0).filter((e) => e.body.t === 'turn.completed').length === 1, 3000);

    coRuleId = 'rule-co-approval-only';
    await owner.input('s:w-co-risk', 'approval-only');
    await until(() => w.gw.hub.snapshot('s:w-co-risk').pendingRequests.some((r) => r.requestId === 'co-q-on'), 3000);
    expect(w.gw.hub.snapshot('s:w-co-risk').pendingRequests[0]!.resolver?.kind).toBe('human');
    expect(calloutAnswered).toBe(0);
    await owner.command({ type: 'resolve', sessionKey: 's:w-co-risk', requestId: 'co-q-on', decision: { kind: 'answer', answers: { q0: 'h2' } } });
    h.close();
    await until(() => w.gw.host.hostPeer() === undefined, 3000);

    // 5) P0-2 (`RS-7`): `passOnAllPendingAgent('host_restarted')` MUST NOT reopen an unconfirmed hydrated `pending_agent` request!
    await owner.input('s:w-adopt', 'start pending agent');
    await until(() => w.gw.lanes.get('s:w-adopt')?.pendingRequest('adopt-agent-1')?.resolver.kind === 'agent', 3000);
    const adoptLane = w.gw.lanes.get('s:w-adopt')!;
    // Simulate a hydrated unconfirmed `pending_agent` request (no active in-memory grant, `confirmed: false`) as after SIGKILL on an adopting harness.
    const rawPending = (adoptLane as unknown as { requests: Map<string, { confirmed: boolean }> }).requests.get('adopt-agent-1')!;
    rawPending.confirmed = false;
    (w.gw.ioRuleEngine as unknown as { activeGrants: Map<string, unknown>; activeGrantsByInputId: Map<string, unknown> }).activeGrants.clear();
    (w.gw.ioRuleEngine as unknown as { activeGrantsByInputId: Map<string, unknown> }).activeGrantsByInputId.clear();

    const escRestart = await w.gw.ioRuleEngine.passOnAllPendingAgent('host_restarted');
    expect(escRestart).not.toContain('adopt-agent-1');
    expect(adoptLane.pendingRequest('adopt-agent-1')?.confirmed).toBe(false);
    expect(adoptLane.pendingRequest('adopt-agent-1')?.resolver.kind).toBe('agent');

    // Also confirm `Lane.resolveRequest` with `byOverride` checks caller session & `expectedTurnKey` even on an active agent resolver!
    rawPending.confirmed = true;
    const wrongCallerRes = await adoptLane.resolveRequest(
      'adopt-agent-1',
      { kind: 'answer', answers: { q0: 'wrong-caller' } },
      { kind: 'agent', principal: { id: 'session:s:del-reused', labels: ['agent'] }, evidence: 'device_only', via: 'rule:rule-adopt', adapter: 'rule' },
      { byOverride: { kind: 'agent', id: 'agent:helper-agent', where: 'rule:rule-adopt', ruleId: 'rule-adopt' } },
    );
    expect(wrongCallerRes).toMatchObject({ ok: false, reason: 'grant_expired' });
    const wrongTurnRes = await adoptLane.resolveRequest(
      'adopt-agent-1',
      { kind: 'answer', answers: { q0: 'wrong-turn' } },
      { kind: 'agent', principal: { id: 'session:s:del-adopt', labels: ['agent'] }, evidence: 'device_only', via: 'rule:rule-adopt', adapter: 'rule' },
      { byOverride: { kind: 'agent', id: 'agent:helper-agent', where: 'rule:rule-adopt', ruleId: 'rule-adopt' }, expectedTurnKey: 'wrong-turn-key' },
    );
    expect(wrongTurnRes).toMatchObject({ ok: false, reason: 'grant_expired' });
  });

  it('A followed terminal and a pane session take agent answers as any session does: the answer is pressed in the pane, a hand-opened terminal may answer, high-risk stays human (decision 68) #IR-3 #RQ-6 #RQ-8', async () => {
    const TERM_OBSERVE = { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript' } as const;
    const decisions = new Map<string, Decision>();
    const termDelPrompts: string[] = [];
    const helperPrompts: string[] = [];

    const script: FakeTurnScript = async (t) => {
      const sk = sessionKeyOf(t);
      const text = promptTextOf(t);
      // A terminal a person opened (no `origin: 'pane'`) and one the host opened in a pane (`origin: 'pane'`).
      if (sk === 's:term' || sk === 's:term-del') t.emit({ t: 'session.bound', nativeId: `nat-${sk}`, observe: TERM_OBSERVE });
      if (sk === 's:pane') t.emit({ t: 'session.bound', nativeId: 'nat-pane', observe: { ...TERM_OBSERVE, origin: 'pane' } });

      const ask = async (shapes: Array<BodyOf<'request.opened'>>) => {
        for (const b of shapes) t.emit(b);
        await Promise.all(shapes.map(async (b) => decisions.set(b.requestId, await t.waitDecision(b.requestId))));
      };
      const question = (requestId: string): BodyOf<'request.opened'> => ({
        t: 'request.opened',
        requestId,
        kind: 'question',
        title: `Pick a ring (${requestId})`,
        risk: {},
        questions: [{ id: 'ring', text: 'Which ring?', options: [{ label: 'canary' }, { label: 'staging' }] }],
        allowedDecisions: ['answer', 'deny'],
        allowAlways: false,
        defaultDeny: false,
      });

      if (sk === 's:term' && text.includes('ask low')) return ask([question('term-q-1')]);
      if (sk === 's:term' && text.includes('ask high')) {
        return ask([
          { t: 'request.opened', requestId: 'term-hr-elev', kind: 'file_change', title: 'Elevated edit', risk: { writes: true, elevated: true }, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: false },
          { t: 'request.opened', requestId: 'term-hr-perm', kind: 'permissions', title: 'Network perm', risk: { elevated: true }, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true },
        ]);
      }
      if (sk === 's:pane' && text.includes('ask low')) return ask([question('pane-q-1')]);
      if (sk === 's:term-del' && !text.includes('boot')) {
        termDelPrompts.push(text);
        await new Promise<void>((r) => t.signal.addEventListener('abort', () => r(), { once: true }));
        return;
      }
      if (sk === 's:helper') {
        helperPrompts.push(text);
        await new Promise<void>((r) => t.signal.addEventListener('abort', () => r(), { once: true }));
        return;
      }
      t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
    };

    const w = await daemon({
      script,
      // `s:term-del` is a terminal a person opened that the host follows (what the executor reports for one).
      gateway: {
        reachListen: {
          targetInfo: (target) =>
            target === 's:term-del'
              ? { observed: true, projected: true, supportsExit: false, machine: 'local', pane: { mux: 'herdr', server: 'default', id: 'p-term-del' } }
              : undefined,
        },
      },
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['fake:alice', 'local:me'], routes: [] }),
      },
      raw: {
        policy: { owners: ['fake:alice', 'local:me'] },
        agents: { 'worker-agent': { harness: 'claude-code' }, 'helper-agent': { harness: 'claude-code' } },
        defaultAgent: 'worker-agent',
        rules: [
          {
            id: 'pane-helper',
            on: ['question'],
            when: { sessions: ['s:pane'] },
            steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:helper' }, standing: 'answer', timeout: '30s' }],
          },
        ],
      },
    });
    const owner = await w.client();
    for (const [sk, ag] of [
      ['s:term', 'worker-agent'],
      ['s:pane', 'worker-agent'],
      ['s:term-del', 'helper-agent'],
      ['s:helper', 'helper-agent'],
    ] as const) {
      await owner.createSession({ sessionKey: sk, agent: ag });
    }
    const { client: termDelClient } = await connectSessionClient(w, 's:term-del', 'helper-agent');
    const { client: helperClient } = await connectSessionClient(w, 's:helper', 'helper-agent');

    // The answering agent is a terminal a person opened: it follows it, and `rules.add` takes it.
    await owner.input('s:term-del', 'boot');
    await until(() => w.gw.hub.log.read('s:term-del', 0).some((e) => e.body.t === 'turn.completed'), 3000);
    const added = await owner.rulesAdd({
      id: 'term-answers-term',
      on: ['request'],
      when: { sessions: ['s:term'], kinds: ['question', 'file_change'], maxRisk: 'medium' },
      steps: [{ target: { kind: 'agent', sessionKey: 's:term-del' }, standing: 'answer', timeout: '30s' }],
    });
    expect(added.rule.id).toBe('term-answers-term');

    const resolvedBody = (sk: string, requestId: string) =>
      w.gw.hub.log
        .read(sk, 0)
        .find((e) => e.body.t === 'request.resolved' && (e.body as BodyOf<'request.resolved'>).requestId === requestId)
        ?.body as BodyOf<'request.resolved'> | undefined;

    // (a) A low-risk screen card of the hand-opened terminal goes to the agent the rule names; that agent
    // (itself a terminal the host follows) receives the request as it takes any item, by `listen.next`
    // (`aio answer` from a terminal, RF-17), and its answer is pressed in the asking pane.
    await owner.input('s:term', 'ask low');
    await until(() => w.gw.hub.snapshot('s:term').pendingRequests.some((r) => r.requestId === 'term-q-1'), 3000);
    expect(w.gw.hub.snapshot('s:term').pendingRequests.find((r) => r.requestId === 'term-q-1')!.resolver?.kind).toBe('agent');
    const pulled = await termDelClient.listenNext({ target: 's:term-del', waitMs: 3000, once: true });
    expect(pulled.items.map((i) => `${i.summary}\n${i.body ?? ''}`).join('\n')).toContain('term-q-1');
    await termDelClient.command({
      type: 'resolve',
      sessionKey: 's:term',
      requestId: 'term-q-1',
      decision: { kind: 'answer', answers: { ring: 'canary' } },
    } as ClientCommand);
    await until(() => decisions.has('term-q-1'), 3000);
    expect(decisions.get('term-q-1')).toEqual({ kind: 'answer', answers: { ring: 'canary' } });
    expect(resolvedBody('s:term', 'term-q-1')?.by).toMatchObject({ kind: 'agent' });

    // (a) The same for a pane the host opened, answered by a hosted agent.
    await owner.input('s:pane', 'ask low');
    await until(() => helperPrompts.some((p) => p.includes('Pick a ring (pane-q-1)')), 3000);
    await helperClient.command({
      type: 'resolve',
      sessionKey: 's:pane',
      requestId: 'pane-q-1',
      decision: { kind: 'answer', answers: { ring: 'staging' } },
    } as ClientCommand);
    await until(() => decisions.has('pane-q-1'), 3000);
    expect(decisions.get('pane-q-1')).toEqual({ kind: 'answer', answers: { ring: 'staging' } });
    expect(resolvedBody('s:pane', 'pane-q-1')?.by).toMatchObject({ kind: 'agent' });

    // (c) High-risk and permissions cards of the same terminal stay with a person.
    const promptsBefore = termDelPrompts.length;
    await owner.input('s:term', 'ask high');
    await until(() => w.gw.hub.snapshot('s:term').pendingRequests.length === 2, 3000);
    for (const r of w.gw.hub.snapshot('s:term').pendingRequests) {
      expect(r.resolver?.kind, `${r.requestId} must stay human-only`).toBe('human');
    }
    await new Promise((r) => setTimeout(r, 100));
    expect(termDelPrompts.length).toBe(promptsBefore);
    expect((await termDelClient.listenNext({ target: 's:term-del', waitMs: 0, once: true })).items).toEqual([]);
    for (const id of ['term-hr-elev', 'term-hr-perm']) {
      await owner.command({ type: 'resolve', sessionKey: 's:term', requestId: id, decision: { kind: 'deny' } });
    }
    await until(() => decisions.has('term-hr-elev') && decisions.has('term-hr-perm'), 3000);
  });

  it('A pane card is answered as any request is, in a pane the host opened and in an adopted terminal: the appointed agent\'s allow is pressed, expire and default_answer arm, answer standing needs an input path; only what nobody here can answer waits for a person (decision 68) #IR-3 #RQ-7 #RQ-8 #OV-3 #OV-5', async () => {
    const PANE = { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript' } as const;
    const decisions = new Map<string, Decision>();
    const helperPrompts: string[] = [];

    const fileChange = (requestId: string, extra: Partial<BodyOf<'request.opened'>> = {}): BodyOf<'request.opened'> => ({
      t: 'request.opened',
      requestId,
      kind: 'file_change',
      title: `Terminal write (${requestId})`,
      risk: { writes: true },
      allowedDecisions: ['allow_once', 'deny'],
      allowAlways: false,
      defaultDeny: false,
      ...extra,
    });
    const script: FakeTurnScript = async (t) => {
      const sk = sessionKeyOf(t);
      const text = promptTextOf(t);
      if (sk === 's:helper' || sk === 's:helper2') {
        helperPrompts.push(text);
        await new Promise<void>((r) => t.signal.addEventListener('abort', () => r(), { once: true }));
        return;
      }
      // `s:pane`: a pane the host opened (`origin: 'pane'`); `s:term`: a terminal a person opened that the host
      // follows (no origin); `s:ro`: a terminal that takes no answers from here.
      if (sk === 's:pane') t.emit({ t: 'session.bound', nativeId: 'nat-pane', observe: { ...PANE, origin: 'pane' } });
      if (sk === 's:term' || sk === 's:timed') t.emit({ t: 'session.bound', nativeId: `nat-${sk}`, observe: PANE });
      if (sk === 's:ro') t.emit({ t: 'session.bound', nativeId: 'nat-ro', observe: { input: 'none', answers: 'none', interrupt: 'none', fidelity: 'transcript' } });
      const shapes: Array<BodyOf<'request.opened'>> = [];
      if (sk === 's:pane' && text.includes('ask')) shapes.push(fileChange('obs-screen-1'), fileChange('pane-hr-1', { risk: { writes: true, elevated: true } }));
      if (sk === 's:term' && text.includes('ask')) shapes.push(fileChange('term-screen-1'), fileChange('term-choiceless-1', { allowedDecisions: [] }));
      if (sk === 's:ro' && text.includes('ask')) shapes.push(fileChange('ro-1'));
      if (sk === 's:timed' && text.includes('expire')) shapes.push(fileChange('timed-exp-1'));
      if (sk === 's:timed' && text.includes('default')) {
        shapes.push({
          t: 'request.opened',
          requestId: 'timed-def-1',
          kind: 'question',
          title: 'Pick a ring',
          risk: {},
          questions: [{ id: 'ring', text: 'Which ring?', options: [{ label: 'canary' }, { label: 'staging' }], defaultAnswer: 'canary' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
      }
      for (const b of shapes) t.emit(b);
      const aborted = new Promise<void>((r) => t.signal.addEventListener('abort', () => r(), { once: true }));
      await Promise.race([Promise.all(shapes.map(async (b) => decisions.set(b.requestId, await t.waitDecision(b.requestId)))), aborted]);
      if (!t.signal.aborted) t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
    };

    const w = await daemon({
      script,
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['fake:alice', 'local:me'], routes: [] }),
      },
      raw: {
        policy: { owners: ['fake:alice', 'local:me'] },
        agents: { 'worker-agent': { harness: 'claude-code' }, 'helper-agent': { harness: 'claude-code' } },
        defaultAgent: 'worker-agent',
        rules: [
          {
            id: 'screen-helper',
            on: ['request'],
            when: { sessions: ['s:pane'], kinds: ['file_change', 'question'], maxRisk: 'medium' },
            steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:helper' }, standing: 'answer', timeout: '30s' }],
          },
          {
            id: 'term-helper',
            on: ['request'],
            when: { sessions: ['s:term', 's:ro'], kinds: ['file_change', 'question'], maxRisk: 'medium' },
            steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:helper2' }, standing: 'answer', timeout: '30s' }],
          },
          {
            id: 'screen-timed',
            on: ['request'],
            when: { sessions: ['s:timed', 's:term', 's:ro'] },
            steps: [
              { after: '1s', target: { kind: 'default_answer' } },
              { after: '2s', target: { kind: 'expire' } },
            ],
          },
        ],
      },
    });
    const owner = await w.client();
    for (const [sk, ag] of [
      ['s:pane', 'worker-agent'],
      ['s:term', 'worker-agent'],
      ['s:ro', 'worker-agent'],
      ['s:timed', 'worker-agent'],
      ['s:helper', 'helper-agent'],
      ['s:helper2', 'helper-agent'],
    ] as const) {
      await owner.createSession({ sessionKey: sk, agent: ag });
    }
    const { token: helperToken } = await connectSessionClient(w, 's:helper', 'helper-agent');
    const { token: helper2Token } = await connectSessionClient(w, 's:helper2', 'helper-agent');
    const socketPath = w.config.socketPath;
    const resolvedBody = (sk: string, requestId: string) =>
      w.gw.hub.log
        .read(sk, 0)
        .find((e) => e.body.t === 'request.resolved' && (e.body as BodyOf<'request.resolved'>).requestId === requestId)
        ?.body as BodyOf<'request.resolved'> | undefined;
    const pendingOf = (sk: string, requestId: string) => w.gw.hub.snapshot(sk).pendingRequests.find((r) => r.requestId === requestId);

    // (a) A pane the host opened: the low-risk card goes to the appointed agent, whose `aio answer --allow` is
    // pressed in the pane (the harness gets `allow_once`); the high-risk card stays with a person.
    await owner.input('s:pane', 'ask');
    await until(() => helperPrompts.some((p) => p.includes('obs-screen-1')), 3000);
    expect(pendingOf('s:pane', 'obs-screen-1')?.resolver?.kind).toBe('agent');
    expect(pendingOf('s:pane', 'pane-hr-1')?.resolver?.kind).toBe('human');
    const paneCli = await cliAsSession(helperToken, ['answer', '--socket', socketPath, 's:pane', 'obs-screen-1', '--allow', '--json']);
    expect(paneCli.code).toBe(0);
    await until(() => decisions.has('obs-screen-1'), 3000);
    expect(decisions.get('obs-screen-1')).toEqual({ kind: 'allow_once' });
    expect(resolvedBody('s:pane', 'obs-screen-1')?.by).toMatchObject({ kind: 'agent' });
    await owner.command({ type: 'resolve', sessionKey: 's:pane', requestId: 'pane-hr-1', decision: { kind: 'deny' } });
    await until(() => decisions.has('pane-hr-1'), 3000);

    // (b) The same for a terminal a person opened that the host follows; its choiceless card (nothing to press)
    // is not the agent's and never takes a default or expires.
    await owner.input('s:term', 'ask');
    await until(() => helperPrompts.some((p) => p.includes('term-screen-1')), 3000);
    const termCli = await cliAsSession(helper2Token, ['answer', '--socket', socketPath, 's:term', 'term-screen-1', '--allow', '--json']);
    expect(termCli.code).toBe(0);
    await until(() => decisions.has('term-screen-1'), 3000);
    expect(decisions.get('term-screen-1')).toEqual({ kind: 'allow_once' });
    expect(resolvedBody('s:term', 'term-screen-1')?.by).toMatchObject({ kind: 'agent' });
    expect(pendingOf('s:term', 'term-choiceless-1')?.resolver).toMatchObject({ kind: 'human', principals: [] });

    // (c) A terminal that takes no answers from here: its card is nobody's here, and never expires.
    await owner.input('s:ro', 'ask');
    await until(() => pendingOf('s:ro', 'ro-1') !== undefined, 3000);
    expect(pendingOf('s:ro', 'ro-1')?.resolver).toMatchObject({ kind: 'human', principals: [] });
    await expect(owner.command({ type: 'resolve', sessionKey: 's:ro', requestId: 'ro-1', decision: { kind: 'allow_once' } })).rejects.toBeTruthy();
    expect(helperPrompts.some((p) => p.includes('ro-1'))).toBe(false);

    // (d) `expire` and `default_answer` arm on a pane card as on any request: the rule's plan skips nothing for it.
    const plan = await owner.rulesTest({ event: 'question', sessionKey: 's:timed', requestKind: 'question', riskLevel: 'low', hasDeclaredDefaults: true });
    expect(plan.plan.skipped.some((x) => x.code === 'observed_screen_card' || x.code === 'answered_in_terminal')).toBe(false);
    expect(plan.plan.expire?.ruleId).toBe('screen-timed');
    expect(plan.plan.defaultAnswer?.ruleId).toBe('screen-timed');
    await owner.input('s:timed', 'default');
    await until(() => decisions.has('timed-def-1'), 5000);
    expect(decisions.get('timed-def-1')).toEqual({ kind: 'answer', answers: { ring: 'canary' } });
    expect(resolvedBody('s:timed', 'timed-def-1')?.by).toMatchObject({ kind: 'default' });
    await until(() => w.gw.hub.snapshot('s:timed').turn === null || w.gw.hub.snapshot('s:timed').turn === undefined, 3000);
    await owner.input('s:timed', 'expire');
    await until(() => resolvedBody('s:timed', 'timed-exp-1') !== undefined, 5000);
    expect(resolvedBody('s:timed', 'timed-exp-1')).toMatchObject({ decision: null, by: 'timeout' });
    expect(resolvedBody('s:timed', 'timed-exp-1')?.reason).toMatch(/^expired_/);
    expect(decisions.has('timed-exp-1')).toBe(false);

    // What nobody here can answer stayed open past both deadlines.
    expect(pendingOf('s:term', 'term-choiceless-1')).toBeDefined();
    expect(pendingOf('s:ro', 'ro-1')).toBeDefined();

    // (e) Answer standing: an adopted terminal with an input path (`input: 'pane'`) is appointed as a hosted session;
    // one the host has no input path to (`input: 'none'`) is refused.
    for (const [sk, input] of [
      ['term-adopted:pane', 'pane'],
      ['term-adopted:ro', 'none'],
    ] as const) {
      w.gw.hub.append(sk, {
        ts: Date.now(),
        body: { t: 'session.bound', harness: 'adopted-term', nativeId: `nat-${sk}`, observe: { input, answers: input === 'pane' ? 'screen' : 'none', interrupt: 'keys', fidelity: 'transcript' } },
      });
    }
    const paneApt = await owner.rulesAdd({
      on: ['request'],
      when: { sessions: ['s:nobody'] },
      steps: [{ target: { kind: 'agent', sessionKey: 'term-adopted:pane' }, standing: 'answer' }],
    });
    await owner.rulesRemove(paneApt.rule.id);
    await expect(
      owner.rulesAdd({
        on: ['request'],
        when: { sessions: ['s:nobody'] },
        steps: [{ target: { kind: 'agent', sessionKey: 'term-adopted:ro' }, standing: 'answer' }],
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });
  }, 30_000);
});
