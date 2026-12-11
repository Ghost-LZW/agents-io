import { describe, expect, it } from 'vitest';
import {
  ClientInput,
  prefaceContext,
  type AppointedDecision,
  type BodyOf,
  type ClientCommand,
  type Decision,
  type InputRecord,
  type OpenRequest,
  type Origin,
  type RequestChangeEvent,
  type RequestOverturnResult,
  type RulesAddResult,
  type RulesListResult,
  type RulesRemoveResult,
} from '@agents-io/protocol';
import { LocalClient, validateHostAgentResolver } from '@agents-io/kernel';
import { FakeChannel, defaultChannelCaps, type FakeTurnApi, type FakeTurnScript } from '@agents-io/testkit';
import { commandHelp } from '../src/cli.js';
import { resolveConfig } from '../src/defaults.js';
import { cli } from './cli-helpers.js';
import { cleanups, daemon, tmp, until, type World } from './helpers.js';
import { mcpCall, mcpTools } from './output-tools-helpers.js';

/*
 * Appointments are ordinary IO rules (decision 86): a config `policy.appointments` entry `X` is the rule
 * `legacy:appoint:X`, a runtime one is the rule of its id, and the appointed agent answers with the ordinary tool
 * (`aio answer`, `answer_request`, the session `resolve` command) like any agent a rule gave answer standing.
 */

async function untilAsync<T>(get: () => Promise<T | undefined | false>, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await get();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 15));
  }
}

/** The request a rule step routed to an agent, read from its review prompt (`Asking session: …`, `Request ID: …`). */
const askedOf = (text: string): { sessionKey: string; requestId: string } => {
  const sessionKey = /^Asking session: (\S+)/m.exec(text)?.[1];
  const requestId = /^Request ID: (\S+)/m.exec(text)?.[1];
  if (!sessionKey || !requestId) throw new Error(`no asked request in prompt: ${text.slice(0, 200)}`);
  return { sessionKey, requestId };
};

/** The ordinary answer of an agent a rule gave answer standing (`#IR-3`). */
const answerCmd = (asked: { sessionKey: string; requestId: string }, decision: Decision, note?: string): ClientCommand =>
  ({ type: 'resolve', sessionKey: asked.sessionKey, requestId: asked.requestId, decision, ...(note !== undefined ? { note } : {}) }) as unknown as ClientCommand;

/** The ordinary pass-on of an agent a rule gave answer standing. */
const passOnCmd = (asked: { sessionKey: string; requestId: string }, note?: string): ClientCommand =>
  ({ type: 'resolve', sessionKey: asked.sessionKey, requestId: asked.requestId, passOn: true, ...(note !== undefined ? { note } : {}) }) as unknown as ClientCommand;

/** A review prompt carries no legacy token and no deprecated reply section (decision 86). */
const expectNoToken = (text: string): void => {
  expect(text).not.toMatch(/rv_[a-f0-9]{48}/);
  expect(text).not.toContain('Legacy compatibility reply');
  expect(text).not.toContain('aio request reply');
};

const promptTextOf = (t: FakeTurnApi): string =>
  t.inputs
    .flatMap((i) => i.content)
    .map((c) => (c.type === 'text' ? c.text : ''))
    .join('\n');

const sessionKeyOf = (t: FakeTurnApi): string => t.inputs[0]!.replyRoute.conversationId;

/** Connect a real Unix-socket `LocalClient` authenticated as a session token for `sessionKey`. */
async function connectSessionClient(w: World, sessionKey: string, agent: string): Promise<{ client: LocalClient; token: string }> {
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

const ctx = (dir: string) => ({ env: {}, baseDir: dir, cwd: dir });

describe('Part B: appointed agents as ordinary rules (decision 86) — real second-session integration, CLI, overturn, and refusal matrix #RQ-6 #RQ-8 #RQ-1 #RS-7 #FD-5', () => {
  it('B1: scoped answer via config appointment + runtime rule, CLI (rules add/list/remove, answer, requests --by-agent), real second session RPC, rule attribution, audit & feed notice, no review token #IR-3 #IR-5 #RQ-8 #RQ-1 #FD-5', async () => {
    const workerDecisions: Array<{ id: string; decision: Decision }> = [];
    const delegateSeenInputs: InputRecord[] = [];
    const delegatePrompts: string[] = [];
    let workerTurnCount = 0;
    let delegateClient!: LocalClient;
    let delegateToken!: string;
    let socketPath = '';

    const script: FakeTurnScript = async (t) => {
      const sk = sessionKeyOf(t);
      const text = promptTextOf(t);
      if (sk === 's:worker') {
        workerTurnCount++;
        if (workerTurnCount === 1) {
          // 1) Low-risk question answered via the real session-token RPC `resolve` (static config appointment).
          t.emit({
            t: 'request.opened',
            requestId: 'q-env-1',
            kind: 'question',
            title: 'Target deploy environment?',
            risk: {},
            questions: [{ id: 'env', text: 'Which env?', options: [{ label: 'staging' }, { label: 'canary' }] }],
            allowedDecisions: ['answer', 'deny'],
            allowAlways: false,
            defaultDeny: false,
          });
          const d1 = await t.waitDecision('q-env-1');
          workerDecisions.push({ id: 'q-env-1', decision: d1 });
          t.emit({ t: 'text.snapshot', text: `deployed to ${d1.kind === 'answer' ? String(d1.answers.env) : d1.kind}`, final: true }, { audience: 'answer' });
          return;
        }
        if (workerTurnCount === 2) {
          // 2) Medium-risk workspace file_change answered via CLI `aio answer` (runtime rule from `aio rules add`).
          t.emit({
            t: 'request.opened',
            requestId: 'fc-readme-2',
            kind: 'file_change',
            title: 'Update README.md badges',
            inputPreview: 'diff --git a/README.md b/README.md',
            risk: { writes: true },
            allowedDecisions: ['allow_once', 'allow_session', 'deny'],
            allowAlways: true,
            defaultDeny: false,
          });
          const d2 = await t.waitDecision('fc-readme-2');
          workerDecisions.push({ id: 'fc-readme-2', decision: d2 });
          t.emit({ t: 'text.snapshot', text: `file_change: ${d2.kind}`, final: true }, { audience: 'answer' });
          return;
        }
        t.emit({ t: 'text.snapshot', text: 'unexpected extra worker turn', final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:delegate') {
        delegateSeenInputs.push(t.inputs[0]!);
        delegatePrompts.push(text);
        expectNoToken(text);

        if (text.includes('Request ID: q-env-1')) {
          // A config appointment is the ordinary rule `legacy:appoint:<id>`: the prompt is an IO rule review and no
          // review token hash is written while the grant is active.
          expect(text).toContain('[IO Rule Agent Review — rule legacy:appoint:cfg-q-low step 0, authorized by fake:alice]');
          expect(askedOf(text)).toEqual({ sessionKey: 's:worker', requestId: 'q-env-1' });
          const waitRow = w.gw.records.db
            .prepare('SELECT state, review_token_hash FROM request_wait_state WHERE session_key = ? AND request_id = ?')
            .get('s:worker', 'q-env-1') as { state: string; review_token_hash: string | null } | undefined;
          expect(waitRow?.state).toBe('pending_agent');
          expect(waitRow?.review_token_hash).toBeNull();

          const res = await delegateClient.command(
            answerCmd(askedOf(text), { kind: 'answer', answers: { env: 'staging' } }, 'Staging is the default non-prod target'),
          );
          expect(res).toEqual({
            ok: true,
            action: 'answer',
            sessionKey: 's:worker',
            requestId: 'q-env-1',
            settled: true,
          });
          t.emit({ t: 'text.snapshot', text: 'replied staging', final: true }, { audience: 'answer' });
          return;
        }

        if (text.includes('Request ID: fc-readme-2')) {
          expect(text).toContain('[IO Rule Agent Review — rule rt-fc-med step 0, authorized by ');
          // The ordinary CLI `aio answer` with the delegate's session token.
          const cliRes = await cliAsSession(delegateToken, [
            'answer',
            '--socket',
            socketPath,
            's:worker',
            'fc-readme-2',
            '--allow',
            '--note',
            'Workspace README badge edit verified',
            '--json',
          ]);
          expect(cliRes.code).toBe(0);
          expect(JSON.parse(cliRes.out)).toEqual({
            ok: true,
            action: 'answer',
            sessionKey: 's:worker',
            requestId: 'fc-readme-2',
            settled: true,
          });
          t.emit({ t: 'text.snapshot', text: 'approved file_change via cli', final: true }, { audience: 'answer' });
          return;
        }
      }

      t.emit({ t: 'text.snapshot', text: 'seed ok', final: true }, { audience: 'answer' });
    };

    const dmBot = new FakeChannel('dm-bot', defaultChannelCaps);
    const w = await daemon({
      script,
      moreChannels: [dmBot],
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['fake:alice', 'dm-bot:alice', 'local:me'], routes: [] }),
      },
      raw: {
        policy: {
          owners: ['fake:alice', 'dm-bot:alice'],
          appointments: [
            {
              id: 'cfg-q-low',
              appointedBy: 'fake:alice',
              delegate: { sessionKey: 's:delegate' },
              scope: { agents: ['worker'], kinds: ['question'], maxRisk: 'low' },
              timeoutMs: 30_000,
            },
          ],
        },
        agents: {
          worker: { harness: 'claude-code' },
          reviewer: { harness: 'claude-code' },
        },
        defaultAgent: 'worker',
        feed: {
          routes: [
            {
              id: 'owner-req-feed',
              when: ['request'],
              to: { channel: 'dm-bot', account: 'default', conversationId: 'dm-owner' },
            },
          ],
        },
      },
    });
    socketPath = w.config.socketPath;

    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:worker', agent: 'worker' });
    await owner.createSession({ sessionKey: 's:delegate', agent: 'reviewer' });
    ({ client: delegateClient, token: delegateToken } = await connectSessionClient(w, 's:delegate', 'reviewer'));

    // The config appointment is the ordinary rule `legacy:appoint:cfg-q-low`, and the `appointments.list` alias still
    // shows it under its own id.
    const rulesInit = await owner.rulesList();
    expect(rulesInit.rules.find((r) => r.id === 'legacy:appoint:cfg-q-low')).toMatchObject({
      on: ['request'],
      when: { agents: ['worker'], kinds: ['question'], maxRisk: 'low' },
      steps: [{ target: { kind: 'agent', sessionKey: 's:delegate' }, standing: 'answer' }],
    });
    const listedInit = await owner.appointmentsList();
    expect(listedInit.appointments).toEqual([
      expect.objectContaining({
        id: 'cfg-q-low',
        source: 'config',
        appointedBy: 'fake:alice',
        delegate: { sessionKey: 's:delegate' },
        scope: { agents: ['worker'], kinds: ['question'], maxRisk: 'low' },
      }),
    ]);

    // Turn 1: worker opens low-risk question -> delegated via static config appointment to real second session `s:delegate`.
    await owner.input('s:worker', 'run deploy');
    await until(() => workerDecisions.length === 1, 5000);
    await until(
      () => w.gw.hub.log.read('s:worker', 0).filter((e) => e.body.t === 'turn.completed').length === 1,
      5000,
    );
    expect(workerDecisions[0]).toEqual({ id: 'q-env-1', decision: { kind: 'answer', answers: { env: 'staging' } } });

    // Ensure no spurious wake turn was injected into `s:worker`.
    await new Promise((r) => setTimeout(r, 80));
    expect(workerTurnCount).toBe(1);

    // Log attribution carries `by.kind = 'agent'` (never owner standing) and the rule that gave the standing.
    const resolved1 = w.gw.hub.log
      .read('s:worker', 0)
      .find((e) => e.body.t === 'request.resolved' && (e.body as BodyOf<'request.resolved'>).requestId === 'q-env-1')
      ?.body as BodyOf<'request.resolved'>;
    expect(resolved1).toMatchObject({
      requestId: 'q-env-1',
      decision: { kind: 'answer', answers: { env: 'staging' } },
      by: {
        kind: 'agent',
        id: 'agent:reviewer',
        where: 'rule:legacy:appoint:cfg-q-low',
        ruleId: 'legacy:appoint:cfg-q-low',
        appointedBy: 'fake:alice',
        appointmentId: 'cfg-q-low',
      },
      reason: 'appointed_agent',
    });

    // Hygiene checks: channelContext never carries reviewToken or delegationChain; delegationChain is on InputRecord;
    // no review token reaches the worker's events or any request_wait_state row.
    expect(delegateSeenInputs[0]!.delegationChain).toEqual(['s:worker']);
    expect(delegateSeenInputs[0]!.channelContext).toEqual({ channel: 'local' });
    expect('reviewToken' in delegateSeenInputs[0]!.channelContext).toBe(false);
    expect('delegationChain' in delegateSeenInputs[0]!.channelContext).toBe(false);
    expect(JSON.stringify(w.gw.hub.log.read('s:worker', 0))).not.toMatch(/rv_[a-f0-9]{48}/);
    const hashed = w.gw.records.db.prepare('SELECT COUNT(*) AS n FROM request_wait_state WHERE review_token_hash IS NOT NULL').get() as { n: number };
    expect(Number(hashed.n)).toBe(0);

    // Re-answering the settled request gets `grant_expired` (RQ-1).
    await expect(
      delegateClient.command(passOnCmd({ sessionKey: 's:worker', requestId: 'q-env-1' })),
    ).rejects.toMatchObject({ code: 'grant_expired' });

    // An owner connection answers as the owner, never as the agent: it cannot pass on (`bad_request`).
    await expect(
      owner.command(passOnCmd({ sessionKey: 's:worker', requestId: 'q-env-1' })),
    ).rejects.toMatchObject({ code: 'bad_request' });

    // Add a runtime rule giving `s:delegate` answer standing via CLI `aio rules add`, list it via `aio rules list`,
    // then trigger a medium-risk file_change.
    const addCli = await cli([
      'rules',
      'add',
      '--socket',
      socketPath,
      '--id',
      'rt-fc-med',
      '--on',
      'request',
      '--session',
      's:worker',
      '--kinds',
      'file_change',
      '--max-risk',
      'medium',
      '--delegate',
      's:delegate',
      '--standing',
      'answer',
      '--timeout',
      '30s',
      '--json',
    ]);
    expect(addCli.code).toBe(0);
    const added = JSON.parse(addCli.out) as RulesAddResult;
    expect(added.rule).toMatchObject({
      id: 'rt-fc-med',
      source: 'runtime',
      on: ['request'],
      when: { sessions: ['s:worker'], kinds: ['file_change'], maxRisk: 'medium' },
    });
    expect(added.rule.steps).toHaveLength(1);
    expect(added.rule.steps[0]).toMatchObject({ target: { kind: 'agent', sessionKey: 's:delegate' }, standing: 'answer', timeout: 30_000 });

    const listCli = await cli(['rules', 'list', '--socket', socketPath, '--json']);
    expect(listCli.code).toBe(0);
    expect((JSON.parse(listCli.out) as RulesListResult).rules.map((r) => r.id)).toEqual(
      expect.arrayContaining(['rt-fc-med', 'legacy:appoint:cfg-q-low']),
    );
    // The `appointments.list` alias lists the ordinary rule too (runtime first).
    expect((await owner.appointmentsList()).appointments.map((a) => a.id)).toEqual(['rt-fc-med', 'cfg-q-low']);

    // Turn 2: worker opens medium-risk file_change -> delegate answers via CLI `aio answer --allow`.
    await owner.input('s:worker', 'edit readme');
    await until(() => workerDecisions.length === 2, 5000);
    await until(
      () => w.gw.hub.log.read('s:worker', 0).filter((e) => e.body.t === 'turn.completed').length === 2,
      5000,
    );
    expect(workerDecisions[1]).toEqual({ id: 'fc-readme-2', decision: { kind: 'allow_once' } });
    expect(workerTurnCount).toBe(2);
    const resolved2 = w.gw.hub.log
      .read('s:worker', 0)
      .find((e) => e.body.t === 'request.resolved' && (e.body as BodyOf<'request.resolved'>).requestId === 'fc-readme-2')
      ?.body as BodyOf<'request.resolved'>;
    expect(resolved2.by).toMatchObject({ kind: 'agent', id: 'agent:reviewer', where: 'rule:rt-fc-med', ruleId: 'rt-fc-med', appointmentId: 'rt-fc-med' });

    // `appointed_decisions` table, LocalClient API, and CLI `aio requests --by-agent` all list both decisions.
    const byAgentRpc = await owner.requestsAppointedList({ sessionKey: 's:worker' });
    expect(byAgentRpc.decisions).toHaveLength(2);
    expect(byAgentRpc.decisions.map((d) => d.requestId).sort()).toEqual(['fc-readme-2', 'q-env-1']);

    const byAgentCli = await cli(['requests', '--by-agent', '--session', 's:worker', '--socket', socketPath, '--json']);
    expect(byAgentCli.code).toBe(0);
    const parsedByAgent = JSON.parse(byAgentCli.out) as { decisions: AppointedDecision[] };
    expect(parsedByAgent.decisions).toHaveLength(2);
    expect(parsedByAgent.decisions.find((d) => d.requestId === 'q-env-1')).toMatchObject({
      appointmentId: 'cfg-q-low',
      appointedBy: 'fake:alice',
      delegateSessionKey: 's:delegate',
      delegateAgent: 'reviewer',
      note: 'Staging is the default non-prod target',
    });
    expect(parsedByAgent.decisions.find((d) => d.requestId === 'fc-readme-2')).toMatchObject({
      appointmentId: 'rt-fc-med',
      delegateSessionKey: 's:delegate',
      decision: { kind: 'allow_once' },
      note: 'Workspace README badge edit verified',
    });

    // `feed.routes` (`when: ['request']`) received `request.answered_by_agent` owner notices for both decisions!
    await until(() => dmBot.sent.filter((s) => s.msg.text.includes('answered for you by')).length >= 2, 5000);
    const feedTexts = dmBot.sent.map((s) => s.msg.text);
    expect(feedTexts.some((txt) => txt.includes('Target deploy environment?') && txt.includes('agent:reviewer') && txt.includes('cfg-q-low'))).toBe(true);
    expect(feedTexts.some((txt) => txt.includes('Update README.md badges') && txt.includes('agent:reviewer') && txt.includes('rt-fc-med'))).toBe(true);

    // Runtime rule removal via CLI `aio rules remove` revokes it cleanly.
    const rmCli = await cli(['rules', 'remove', 'rt-fc-med', '--socket', socketPath, '--json']);
    expect(rmCli.code).toBe(0);
    expect(JSON.parse(rmCli.out) as RulesRemoveResult).toMatchObject({ removed: true, rule: { id: 'rt-fc-med' } });
    expect((await owner.rulesList()).rules.some((r) => r.id === 'rt-fc-med')).toBe(false);
    expect((await owner.appointmentsList()).appointments.map((a) => a.id)).toEqual(['cfg-q-low']);

    // The `appointments.add` alias for a scope naming sessions AND agents writes two ordinary rules (a rule's
    // conditions all hold): `<id>` with the sessions and `<id>.agents` with the agents; removing `<id>` removes both.
    await owner.appointmentsAdd({
      id: 'rt-both',
      delegate: { sessionKey: 's:delegate' },
      scope: { sessions: ['s:worker'], agents: ['worker'], kinds: ['question'], maxRisk: 'low' },
      timeoutMs: 30_000,
    });
    const bothRules = (await owner.rulesList()).rules;
    const both = bothRules.find((r) => r.id === 'rt-both');
    const bothAgents = bothRules.find((r) => r.id === 'rt-both.agents');
    expect(both?.when).toMatchObject({ sessions: ['s:worker'], kinds: ['question'], maxRisk: 'low' });
    expect(both?.when?.agents).toBeUndefined();
    expect(bothAgents?.when).toMatchObject({ agents: ['worker'], kinds: ['question'], maxRisk: 'low' });
    expect(bothAgents?.when?.sessions).toBeUndefined();
    expect(await owner.appointmentsRemove('rt-both')).toMatchObject({ removed: true });
    expect((await owner.rulesList()).rules.some((r) => r.id === 'rt-both' || r.id === 'rt-both.agents')).toBe(false);
  });

  it('B2: the ordinary pass-on with findings escalates to human with passUp.note in OpenRequest, aio requests, and feed.routes cards while preserving openedAt and turnKey #IR-3 #RQ-8 #FD-5', async () => {
    const workerDecisions: Decision[] = [];
    let delegateClient!: LocalClient;
    let initialOpenedAt = 0;
    let initialTurnKey = '';

    const script: FakeTurnScript = async (t) => {
      const sk = sessionKeyOf(t);
      const text = promptTextOf(t);
      if (sk === 's:worker') {
        t.emit({
          t: 'request.opened',
          requestId: 'fc-passup-1',
          kind: 'file_change',
          title: 'Modify billing schema',
          inputPreview: 'ALTER TABLE invoices ...',
          risk: { writes: true },
          allowedDecisions: ['allow_once', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        const d = await t.waitDecision('fc-passup-1');
        workerDecisions.push(d);
        t.emit({ t: 'text.snapshot', text: `done: ${d.kind}`, final: true }, { audience: 'answer' });
        return;
      }
      if (sk === 's:delegate') {
        expectNoToken(text);
        // Wait a short beat so escalatedAt / waitingSince strictly advances past openedAt.
        const beforeRow = w.gw.records.db
          .prepare('SELECT opened_at, turn_key FROM request_wait_state WHERE session_key = ? AND request_id = ?')
          .get('s:worker', 'fc-passup-1') as { opened_at: number; turn_key: string };
        initialOpenedAt = beforeRow.opened_at;
        initialTurnKey = beforeRow.turn_key;
        await new Promise((r) => setTimeout(r, 25));

        const res = await delegateClient.command(passOnCmd(askedOf(text), 'Schema touches billing columns; needs owner sign-off.'));
        expect(res).toEqual({
          ok: true,
          action: 'pass_up',
          sessionKey: 's:worker',
          requestId: 'fc-passup-1',
          escalated: true,
        });
        t.emit({ t: 'text.snapshot', text: 'passed up', final: true }, { audience: 'answer' });
      }
    };

    const dmBot = new FakeChannel('dm-bot', defaultChannelCaps);
    const w = await daemon({
      script,
      moreChannels: [dmBot],
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['fake:alice', 'dm-bot:alice', 'local:me'], routes: [] }),
      },
      raw: {
        policy: {
          owners: ['fake:alice', 'dm-bot:alice'],
          appointments: [
            {
              id: 'apt-passup',
              appointedBy: 'fake:alice',
              delegate: { sessionKey: 's:delegate' },
              scope: { sessions: ['s:worker'], kinds: ['file_change'], maxRisk: 'medium' },
              timeoutMs: 30_000,
            },
          ],
        },
        agents: {
          worker: { harness: 'claude-code' },
          reviewer: { harness: 'claude-code' },
        },
        defaultAgent: 'worker',
        feed: {
          routes: [
            {
              id: 'owner-cards',
              when: ['request'],
              to: { channel: 'dm-bot', account: 'default', conversationId: 'dm-owner' },
            },
          ],
        },
      },
    });

    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:worker', agent: 'worker' });
    await owner.createSession({ sessionKey: 's:delegate', agent: 'reviewer' });
    ({ client: delegateClient } = await connectSessionClient(w, 's:delegate', 'reviewer'));

    await owner.input('s:worker', 'migrate billing');

    // Wait for escalation to human (`waitState === 'open'` and `passUp` populated).
    const escalatedReq = await untilAsync(async () => {
      const list = await owner.requestsList({ sessionKey: 's:worker' });
      const r = list.requests.find((x) => x.requestId === 'fc-passup-1' && x.waitState === 'open' && x.resolverKind === 'human');
      return r ?? false;
    }, 5000);

    expect(escalatedReq.passUp).toMatchObject({
      by: 's:delegate',
      reason: 'agent_pass_up',
      note: 'Schema touches billing columns; needs owner sign-off.',
    });
    expect(escalatedReq.openedAt).toBe(initialOpenedAt);
    expect(escalatedReq.waitingSince).toBeGreaterThan(initialOpenedAt);

    // `pendingMeta[requestId].openedAt` and `request_wait_state.turn_key` remained unchanged across escalation!
    const snap = w.gw.hub.snapshot('s:worker');
    expect(snap.pendingMeta?.['fc-passup-1']?.openedAt).toBe(initialOpenedAt);
    const afterRow = w.gw.records.db
      .prepare('SELECT turn_key, opened_at, waiting_since, state, pass_up_note FROM request_wait_state WHERE session_key = ? AND request_id = ?')
      .get('s:worker', 'fc-passup-1') as {
        turn_key: string;
        opened_at: number;
        waiting_since: number;
        state: string;
        pass_up_note: string | null;
      };
    expect(afterRow.turn_key).toBe(initialTurnKey);
    expect(afterRow.opened_at).toBe(initialOpenedAt);
    expect(afterRow.waiting_since).toBeGreaterThan(initialOpenedAt);
    expect(afterRow.state).toBe('open');
    expect(afterRow.pass_up_note).toBe('Schema touches billing columns; needs owner sign-off.');

    // CLI `aio requests` displays the pass-up findings note.
    const cliList = await cli(['requests', '--session', 's:worker', '--socket', w.config.socketPath]);
    expect(cliList.code).toBe(0);
    expect(cliList.out).toContain('Schema touches billing columns; needs owner sign-off.');

    // `feed.routes` card delivered to owner carries the pass-up findings note!
    await until(() => dmBot.sent.some((s) => s.msg.text.includes('Schema touches billing columns; needs owner sign-off.')), 5000);

    // Owner resolves the escalated request -> worker finishes & feed card closes (`FD-5`).
    await owner.command({
      type: 'resolve',
      sessionKey: 's:worker',
      requestId: 'fc-passup-1',
      decision: { kind: 'allow_once' },
    });
    await until(() => workerDecisions.length === 1, 3000);
    expect(workerDecisions[0]).toEqual({ kind: 'allow_once' });
    await until(() => dmBot.sent.some((s) => s.edits.length > 0), 3000);
  });

  it('B3: timeout always passes up (withdrawing unstarted queued review input & expiring the grant), no-reply fallback clips output, owner preemption cleans up, and late ordinary answers get grant_expired #IR-3 #RQ-8 #RQ-1', async () => {
    const workerDecisions = new Map<string, Decision>();
    let releaseDelegateBlocker!: () => void;
    const delegateBlocker = new Promise<void>((r) => {
      releaseDelegateBlocker = r;
    });
    let delegateBusyStarted = false;
    let hangPrompted = false;
    let preemptPrompted = false;

    const script: FakeTurnScript = async (t) => {
      const sk = sessionKeyOf(t);
      const text = promptTextOf(t);

      if (sk === 's:worker-to-q') {
        t.emit({
          t: 'request.opened',
          requestId: 'req-to-queued',
          kind: 'question',
          title: 'Queued timeout test',
          risk: {},
          questions: [{ id: 'q0', text: 'Continue?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        const d = await t.waitDecision('req-to-queued');
        workerDecisions.set('req-to-queued', d);
        return;
      }

      if (sk === 's:worker-to-hang') {
        t.emit({
          t: 'request.opened',
          requestId: 'req-to-hang',
          kind: 'question',
          title: 'Hanging delegate timeout test',
          risk: {},
          questions: [{ id: 'q0', text: 'Proceed?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        const d = await t.waitDecision('req-to-hang');
        workerDecisions.set('req-to-hang', d);
        return;
      }

      if (sk === 's:worker-noreply') {
        t.emit({
          t: 'request.opened',
          requestId: 'req-noreply',
          kind: 'question',
          title: 'No-reply fallback test',
          risk: {},
          questions: [{ id: 'q0', text: 'Which branch?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        const d = await t.waitDecision('req-noreply');
        workerDecisions.set('req-noreply', d);
        return;
      }

      if (sk === 's:worker-preempt') {
        t.emit({
          t: 'request.opened',
          requestId: 'req-preempt',
          kind: 'file_change',
          title: 'Preempted file edit',
          risk: { writes: true },
          allowedDecisions: ['allow_once', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        const d = await t.waitDecision('req-preempt');
        workerDecisions.set('req-preempt', d);
        t.emit({ t: 'text.snapshot', text: `preempted: ${d.kind}`, final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:delegate-busy') {
        if (text.includes('hold busy')) {
          delegateBusyStarted = true;
          await Promise.race([
            delegateBlocker,
            new Promise<void>((r) => t.signal.addEventListener('abort', () => r(), { once: true })),
          ]);
          t.emit({ t: 'text.snapshot', text: 'busy released', final: true }, { audience: 'answer' });
          return;
        }
        // Should never execute the withdrawn queued review input!
        t.emit({ t: 'text.snapshot', text: 'UNEXPECTED_QUEUED_REVIEW_RAN', final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:delegate-hang') {
        expectNoToken(text);
        hangPrompted = true;
        // Hang until aborted / cleanup without replying.
        await new Promise<void>((r) => t.signal.addEventListener('abort', () => r(), { once: true }));
        return;
      }

      if (sk === 's:delegate-noreply') {
        expectNoToken(text);
        // Emit > 1000 chars and finish turn WITHOUT answering.
        const longFindings = `Findings: ${'x'.repeat(1300)}`;
        t.emit({ t: 'text.snapshot', text: longFindings, final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:delegate-preempt') {
        expectNoToken(text);
        preemptPrompted = true;
        // Wait until test finishes / aborts.
        await new Promise<void>((r) => t.signal.addEventListener('abort', () => r(), { once: true }));
      }
    };

    const w = await daemon({
      script,
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['fake:alice', 'local:me'], routes: [] }),
      },
      raw: {
        policy: {
          owners: ['fake:alice'],
          appointments: [
            {
              id: 'apt-to-q',
              appointedBy: 'fake:alice',
              delegate: { sessionKey: 's:delegate-busy' },
              scope: { sessions: ['s:worker-to-q'], kinds: ['question'], maxRisk: 'low' },
              timeoutMs: 5_000,
            },
            {
              id: 'apt-to-hang',
              appointedBy: 'fake:alice',
              delegate: { sessionKey: 's:delegate-hang' },
              scope: { sessions: ['s:worker-to-hang'], kinds: ['question'], maxRisk: 'low' },
              timeoutMs: 5_000,
            },
            {
              id: 'apt-noreply',
              appointedBy: 'fake:alice',
              delegate: { sessionKey: 's:delegate-noreply' },
              scope: { sessions: ['s:worker-noreply'], kinds: ['question'], maxRisk: 'low' },
              timeoutMs: 30_000,
            },
            {
              id: 'apt-preempt',
              appointedBy: 'fake:alice',
              delegate: { sessionKey: 's:delegate-preempt' },
              scope: { sessions: ['s:worker-preempt'], kinds: ['file_change'], maxRisk: 'medium' },
              timeoutMs: 30_000,
            },
          ],
        },
        agents: {
          worker: { harness: 'claude-code' },
          reviewer: { harness: 'claude-code' },
        },
        defaultAgent: 'worker',
      },
    });

    const owner = await w.client();
    for (const sk of ['s:worker-to-q', 's:worker-to-hang', 's:worker-noreply', 's:worker-preempt']) {
      await owner.createSession({ sessionKey: sk, agent: 'worker' });
    }
    for (const sk of ['s:delegate-busy', 's:delegate-hang', 's:delegate-noreply', 's:delegate-preempt']) {
      await owner.createSession({ sessionKey: sk, agent: 'reviewer' });
    }

    const { client: busyDelClient } = await connectSessionClient(w, 's:delegate-busy', 'reviewer');
    const { client: hangDelClient } = await connectSessionClient(w, 's:delegate-hang', 'reviewer');
    const { client: noreplyDelClient } = await connectSessionClient(w, 's:delegate-noreply', 'reviewer');
    const { client: preemptDelClient } = await connectSessionClient(w, 's:delegate-preempt', 'reviewer');

    // Start (a) both timeout scenarios concurrently so total wall time is ~5s!
    await owner.input('s:delegate-busy', 'hold busy');
    await until(() => delegateBusyStarted, 3000);
    await owner.input('s:worker-to-q', 'go queued timeout');
    await owner.input('s:worker-to-hang', 'go hang timeout');

    // The review input queued on busy delegate-busy is the ordinary rule step's input (`rule:<ruleId>:<step>:…`).
    const queuedReviewText = await until(() => {
      const ev = w.gw.hub.log
        .read('s:delegate-busy', 0)
        .find((e) => {
          if (e.body.t !== 'input.admitted') return false;
          const iid = (e.body as BodyOf<'input.admitted'>).input?.inputId;
          return typeof iid === 'string' && iid.startsWith('rule:legacy:appoint:apt-to-q:');
        });
      const inp = (ev?.body as BodyOf<'input.admitted'> | undefined)?.input;
      if (!inp) return false;
      return inp.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
    }, 3000);
    expectNoToken(queuedReviewText);
    expect(askedOf(queuedReviewText)).toEqual({ sessionKey: 's:worker-to-q', requestId: 'req-to-queued' });
    await until(() => hangPrompted, 3000);

    // Meanwhile run (b) no-reply fallback immediately while the 5s timeout ticks!
    await owner.input('s:worker-noreply', 'go noreply');
    const noreplyEsc = await untilAsync(async () => {
      const list = await owner.requestsList({ sessionKey: 's:worker-noreply' });
      const r = list.requests.find((x) => x.requestId === 'req-noreply' && x.waitState === 'open' && x.resolverKind === 'human');
      return r ?? false;
    }, 4000);
    expect(noreplyEsc.passUp?.reason).toBe('agent_no_reply');
    expect(noreplyEsc.passUp?.note).toContain('Findings:');
    expect(noreplyEsc.passUp!.note!.length).toBeLessThanOrEqual(1000);
    await expect(
      noreplyDelClient.command(passOnCmd({ sessionKey: 's:worker-noreply', requestId: 'req-noreply' })),
    ).rejects.toMatchObject({ code: 'grant_expired' });

    // Meanwhile run (c) owner preemption while `s:worker-preempt` is `pending_agent`!
    await owner.input('s:worker-preempt', 'go preempt');
    await until(() => preemptPrompted, 3000);
    const preemptOpen = await owner.requestsList({ sessionKey: 's:worker-preempt' });
    expect(preemptOpen.requests[0]).toMatchObject({
      requestId: 'req-preempt',
      waitState: 'pending_agent',
      resolverKind: 'agent',
    });

    await owner.command({
      type: 'resolve',
      sessionKey: 's:worker-preempt',
      requestId: 'req-preempt',
      decision: { kind: 'allow_once' },
    });
    await until(() => workerDecisions.get('req-preempt')?.kind === 'allow_once', 3000);
    const preemptResolved = w.gw.hub.log
      .read('s:worker-preempt', 0)
      .find((e) => e.body.t === 'request.resolved' && (e.body as BodyOf<'request.resolved'>).requestId === 'req-preempt')
      ?.body as BodyOf<'request.resolved'>;
    expect(preemptResolved.by).toMatchObject({ kind: 'human', id: 'me' });
    const preemptWait = w.gw.records.db
      .prepare('SELECT state, dispatch_id FROM request_wait_state WHERE session_key = ? AND request_id = ?')
      .get('s:worker-preempt', 'req-preempt') as { state: string; dispatch_id: string | null };
    expect(preemptWait.state).toBe('answered');
    // Dispatch settled cleanly (cancelled) and the delegate's late answer gets `grant_expired`.
    const preemptDispatch = (await owner.dispatched()).dispatches.find((d) => d.id === preemptWait.dispatch_id);
    expect(preemptDispatch?.state).toBe('cancelled');
    await expect(
      preemptDelClient.command(answerCmd({ sessionKey: 's:worker-preempt', requestId: 'req-preempt' }, { kind: 'allow_once' })),
    ).rejects.toMatchObject({ code: 'grant_expired' });

    // Now wait for (a) both 5s timeouts to pass up cleanly!
    const [queuedEsc, hangEsc] = await Promise.all([
      untilAsync(async () => {
        const list = await owner.requestsList({ sessionKey: 's:worker-to-q' });
        return list.requests.find((x) => x.requestId === 'req-to-queued' && x.waitState === 'open' && x.resolverKind === 'human') ?? false;
      }, 9000),
      untilAsync(async () => {
        const list = await owner.requestsList({ sessionKey: 's:worker-to-hang' });
        return list.requests.find((x) => x.requestId === 'req-to-hang' && x.waitState === 'open' && x.resolverKind === 'human') ?? false;
      }, 9000),
    ]);

    expect(queuedEsc.passUp?.reason).toBe('agent_timeout');
    expect(hangEsc.passUp?.reason).toBe('agent_timeout');
    // Timeout NEVER answers!
    expect(workerDecisions.has('req-to-queued')).toBe(false);
    expect(workerDecisions.has('req-to-hang')).toBe(false);

    // Grants ended (rows back to `open`) & dispatches settled as `timeout`.
    const qWait = w.gw.records.db
      .prepare('SELECT state, dispatch_id FROM request_wait_state WHERE session_key = ? AND request_id = ?')
      .get('s:worker-to-q', 'req-to-queued') as { state: string; dispatch_id: string };
    const hWait = w.gw.records.db
      .prepare('SELECT state, dispatch_id FROM request_wait_state WHERE session_key = ? AND request_id = ?')
      .get('s:worker-to-hang', 'req-to-hang') as { state: string; dispatch_id: string };
    expect(qWait.state).toBe('open');
    expect(hWait.state).toBe('open');

    const dispatches = (await owner.dispatched()).dispatches;
    const qDisp = dispatches.find((d) => d.id === qWait.dispatch_id);
    const hDisp = dispatches.find((d) => d.id === hWait.dispatch_id);
    expect(['timeout', 'cancelled']).toContain(qDisp?.state);
    expect(['timeout', 'cancelled']).toContain(hDisp?.state);
    expect(qDisp?.endedAt).toBeDefined();
    expect(hDisp?.endedAt).toBeDefined();

    // Late answers get `grant_expired`.
    await expect(
      busyDelClient.command(answerCmd({ sessionKey: 's:worker-to-q', requestId: 'req-to-queued' }, { kind: 'answer', answers: { q0: 'yes' } })),
    ).rejects.toMatchObject({ code: 'grant_expired' });
    await expect(
      hangDelClient.command(answerCmd({ sessionKey: 's:worker-to-hang', requestId: 'req-to-hang' }, { kind: 'answer', answers: { q0: 'yes' } })),
    ).rejects.toMatchObject({ code: 'grant_expired' });

    // Unstarted queued review input on `s:delegate-busy` was withdrawn: releasing the blocker must NOT run the review turn!
    releaseDelegateBlocker();
    await until(() => w.gw.hub.log.read('s:delegate-busy', 0).some((e) => e.body.t === 'turn.completed'), 3000);
    await new Promise((r) => setTimeout(r, 80));
    const busyEvents = w.gw.hub.log.read('s:delegate-busy', 0);
    expect(busyEvents.some((e) => e.body.t === 'input.cancelled')).toBe(true);
    expect(JSON.stringify(busyEvents)).not.toContain('UNEXPECTED_QUEUED_REVIEW_RAN');
  }, 15_000);

  it('B4: honest overturn semantics of ordinary agent answers — deny -> overturned + follow-up approval, running question -> interrupt + correction, completed allow_once -> post_hoc_correction_only + --revoke-appointment (alias of --revoke-rule) revokes the rule #IR-3 #RQ-8', async () => {
    const workerInputsSeen: Array<{ sk: string; text: string }> = [];
    let qWaitingForInterrupt = false;
    let qTurnInterrupted = false;
    let delegateClient!: LocalClient;

    const script: FakeTurnScript = async (t) => {
      const sk = sessionKeyOf(t);
      const text = promptTextOf(t);
      if (sk.startsWith('s:worker-')) {
        workerInputsSeen.push({ sk, text });

        if (sk === 's:worker-deny' && text === 'start deny case') {
          t.emit({
            t: 'request.opened',
            requestId: 'ov-deny-1',
            kind: 'file_change',
            title: 'Update config.json',
            risk: { writes: true },
            allowedDecisions: ['allow_once', 'deny'],
            allowAlways: false,
            defaultDeny: false,
          });
          const d = await t.waitDecision('ov-deny-1');
          t.emit({ t: 'text.snapshot', text: `got ${d.kind}`, final: true }, { audience: 'answer' });
          return;
        }

        if (sk === 's:worker-question' && text === 'start question case') {
          t.emit({
            t: 'request.opened',
            requestId: 'ov-q-2',
            kind: 'question',
            title: 'Pick rollout tier',
            risk: {},
            questions: [{ id: 'tier', text: 'Tier?' }],
            allowedDecisions: ['answer', 'deny'],
            allowAlways: false,
            defaultDeny: false,
          });
          await t.waitDecision('ov-q-2');
          // Keep turn running (no side-effecting tools) so owner overturn can interrupt it.
          t.emit({ t: 'text.delta', delta: 'preparing rollout...' });
          qWaitingForInterrupt = true;
          await new Promise<void>((r) => {
            t.signal.addEventListener(
              'abort',
              () => {
                qTurnInterrupted = true;
                r();
              },
              { once: true },
            );
          });
          return;
        }

        if (sk === 's:worker-allow' && text === 'start allow case') {
          t.emit({
            t: 'request.opened',
            requestId: 'ov-allow-3',
            kind: 'file_change',
            title: 'Patch styles.css',
            risk: { writes: true },
            allowedDecisions: ['allow_once', 'deny'],
            allowAlways: false,
            defaultDeny: false,
          });
          const d = await t.waitDecision('ov-allow-3');
          expect(d.kind).toBe('allow_once');
          t.emit({
            t: 'item.completed',
            item: { id: 'it-fc-1', type: 'file_change', title: 'Patch styles.css', status: 'completed' },
          });
          t.emit({ t: 'text.snapshot', text: 'patched styles.css', final: true }, { audience: 'answer' });
          return;
        }

        t.emit({ t: 'text.snapshot', text: `followup ack: ${text}`, final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:delegate') {
        expectNoToken(text);
        const asked = askedOf(text);
        if (asked.requestId === 'ov-deny-1') {
          await delegateClient.command(answerCmd(asked, { kind: 'deny', message: 'Not needed yet' }, 'Conservative deny'));
        } else if (asked.requestId === 'ov-q-2') {
          await delegateClient.command(answerCmd(asked, { kind: 'answer', answers: { tier: 'canary' } }, 'Start with canary'));
        } else if (asked.requestId === 'ov-allow-3') {
          await delegateClient.command(answerCmd(asked, { kind: 'allow_once' }, 'CSS tweak looks safe'));
        }
        t.emit({ t: 'text.snapshot', text: 'reviewed', final: true }, { audience: 'answer' });
      }
    };

    const w = await daemon({
      script,
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['fake:alice', 'local:me'], routes: [] }),
      },
      raw: {
        policy: {
          owners: ['fake:alice'],
          appointments: [
            {
              id: 'apt-overturn',
              appointedBy: 'fake:alice',
              delegate: { sessionKey: 's:delegate' },
              scope: { sessions: ['s:worker-*'], kinds: ['file_change', 'question'], maxRisk: 'medium' },
              timeoutMs: 30_000,
            },
          ],
        },
        agents: {
          worker: { harness: 'claude-code' },
          reviewer: { harness: 'claude-code' },
        },
        defaultAgent: 'worker',
      },
    });

    const owner = await w.client();
    for (const sk of ['s:worker-deny', 's:worker-question', 's:worker-allow']) {
      await owner.createSession({ sessionKey: sk, agent: 'worker' });
    }
    await owner.createSession({ sessionKey: 's:delegate', agent: 'reviewer' });
    ({ client: delegateClient } = await connectSessionClient(w, 's:delegate', 'reviewer'));

    // (a) Overturn `deny` -> `'overturned'` + follow-up approval turn.
    await owner.input('s:worker-deny', 'start deny case');
    await until(() => w.gw.hub.log.read('s:worker-deny', 0).some((e) => e.body.t === 'turn.completed'), 5000);
    const denyResolved = w.gw.hub.log
      .read('s:worker-deny', 0)
      .find((e) => e.body.t === 'request.resolved' && (e.body as BodyOf<'request.resolved'>).requestId === 'ov-deny-1')
      ?.body as BodyOf<'request.resolved'>;
    expect(denyResolved.by).toMatchObject({ kind: 'agent', where: 'rule:legacy:appoint:apt-overturn', ruleId: 'legacy:appoint:apt-overturn' });
    const ovDeny = await owner.requestsOverturn({
      sessionKey: 's:worker-deny',
      requestId: 'ov-deny-1',
      decision: { kind: 'allow_once' },
      note: 'Go ahead and update config.json',
    });
    expect(ovDeny).toMatchObject({
      sessionKey: 's:worker-deny',
      requestId: 'ov-deny-1',
      overturnStatus: 'overturned',
      inputId: expect.any(String),
    });
    await until(
      () => workerInputsSeen.some((x) => x.sk === 's:worker-deny' && x.text.includes('authorized to proceed')),
      4000,
    );
    expect(
      w.gw.hub.log
        .read('s:worker-deny', 0)
        .some((e) => e.body.t === 'notice' && (e.body as BodyOf<'notice'>).code === 'request_overturned'),
    ).toBe(true);

    // (b) Overturn `question` answer while turn runs -> interrupts + owner correction.
    await owner.input('s:worker-question', 'start question case');
    await until(() => qWaitingForInterrupt, 5000);
    const ovQ = await owner.requestsOverturn({
      sessionKey: 's:worker-question',
      requestId: 'ov-q-2',
      decision: { kind: 'answer', answers: { tier: 'production' } },
      note: 'Skip canary and target production',
      interrupt: true,
    });
    expect(ovQ).toMatchObject({
      sessionKey: 's:worker-question',
      requestId: 'ov-q-2',
      overturnStatus: 'overturned',
      interrupted: true,
      inputId: expect.any(String),
    });
    await until(() => qTurnInterrupted, 4000);
    await until(
      () =>
        workerInputsSeen.some(
          (x) =>
            x.sk === 's:worker-question' &&
            x.text.includes('production') &&
            x.text.includes('Skip canary and target production'),
        ),
      4000,
    );

    // (c) Overturn completed `allow_once` via CLI -> `'post_hoc_correction_only'` + honest warning + `revokeAppointment`.
    await owner.input('s:worker-allow', 'start allow case');
    await until(() => w.gw.hub.log.read('s:worker-allow', 0).some((e) => e.body.t === 'turn.completed'), 5000);
    const ovAllowCli = await cli([
      'requests',
      'overturn',
      's:worker-allow',
      'ov-allow-3',
      '--socket',
      w.config.socketPath,
      '--note',
      'Please revert styles.css',
      '--revoke-appointment',
      '--json',
    ]);
    expect(ovAllowCli.code).toBe(0);
    const ovAllow = JSON.parse(ovAllowCli.out) as RequestOverturnResult;
    expect(ovAllow).toMatchObject({
      sessionKey: 's:worker-allow',
      requestId: 'ov-allow-3',
      overturnStatus: 'post_hoc_correction_only',
      appointmentRevoked: true,
      diffSessionKey: 's:worker-allow',
      inputId: expect.any(String),
    });
    expect(ovAllow.warning).toMatch(/already completed|not automatically undone/i);
    // The appointment's rule was revoked, so neither `rules.list` nor the `appointments.list` alias shows it.
    expect((await owner.rulesList()).rules.some((r) => r.id === 'legacy:appoint:apt-overturn')).toBe(false);
    expect((await owner.appointmentsList()).appointments).toEqual([]);
    await until(
      () => workerInputsSeen.some((x) => x.sk === 's:worker-allow' && x.text.includes('Please revert styles.css')),
      4000,
    );
  });

  it('Refusal matrix (high-risk, out-of-scope, expired/revoked, forbidden delegates, self-appointment, self-session, allow_session/native and another session on the ordinary answer, observed screen card) #IR-3 #RQ-6 #RQ-8', async () => {
    // 1) Config validation refuses high-risk maxRisk, permissions kind, empty scope, and invalid timeoutMs.
    const d = tmp();
    const badCfg = (apt: Record<string, unknown>, re: RegExp) =>
      expect(() =>
        resolveConfig(
          {
            dataDir: d,
            cwd: d,
            policy: { owners: ['fake:alice'], appointments: [apt] },
          },
          ctx(d),
        ),
      ).toThrow(re);
    badCfg(
      { id: 'bad-risk', delegate: { sessionKey: 's:del' }, scope: { agents: ['worker'], kinds: ['question'], maxRisk: 'high' } },
      /invalid config|maxRisk/i,
    );
    badCfg(
      { id: 'bad-perm', delegate: { sessionKey: 's:del' }, scope: { agents: ['worker'], kinds: ['permissions'], maxRisk: 'low' } },
      /invalid config|permissions|forbidden/i,
    );
    badCfg(
      { id: 'bad-empty-scope', delegate: { sessionKey: 's:del' }, scope: { kinds: ['question'], maxRisk: 'low' } },
      /at least one|sessions|agents/i,
    );
    badCfg(
      { id: 'bad-timeout', delegate: { sessionKey: 's:del' }, scope: { agents: ['worker'], kinds: ['question'] }, timeoutMs: 1000 },
      /invalid config|timeoutMs/i,
    );
    badCfg(
      { id: 'bad-run-del', delegate: { sessionKey: 'run:r1' }, scope: { agents: ['worker'], kinds: ['question'] } },
      /run:/i,
    );

    const delegatePrompted: string[] = [];
    let delegateClient!: LocalClient;

    const script: FakeTurnScript = async (t) => {
      const sk = sessionKeyOf(t);
      const text = promptTextOf(t);
      if (sk === 's:delegate') {
        delegatePrompted.push(text);
        await new Promise<void>((r) => t.signal.addEventListener('abort', () => r(), { once: true }));
        return;
      }
      if (sk === 's:observed-screen') {
        t.emit({
          t: 'session.bound',
          nativeId: 'nat-obs-1',
          observe: { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript' },
        });
        t.emit({
          t: 'request.opened',
          requestId: 'obs-fc-1',
          kind: 'file_change',
          title: 'Observed terminal file edit',
          risk: { writes: true },
          allowedDecisions: ['allow_once', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision('obs-fc-1');
        return;
      }
      if (sk === 's:worker-high') {
        // Emit all 6 high-risk shapes sequentially on separate requestIds!
        const shapes: Array<BodyOf<'request.opened'>> = [
          { t: 'request.opened', requestId: 'hr-elev', kind: 'file_change', title: 'Elevated edit', risk: { writes: true, elevated: true }, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: false },
          { t: 'request.opened', requestId: 'hr-perm', kind: 'permissions', title: 'Grant network perm', risk: { elevated: true }, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true },
          { t: 'request.opened', requestId: 'hr-tool-w', kind: 'tool_approval', title: 'Run shell cmd', risk: { writes: true }, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true },
          { t: 'request.opened', requestId: 'hr-omit', kind: 'tool_approval', title: 'Unclassified tool', risk: {}, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true },
          { t: 'request.opened', requestId: 'hr-wn', kind: 'file_change', title: 'Write + exfil', risk: { writes: true, network: true }, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: false },
          { t: 'request.opened', requestId: 'hr-secret', kind: 'question', title: 'Enter secret', risk: {}, questions: [{ id: 's0', text: 'Token?', secret: true }], allowedDecisions: ['answer', 'deny'], allowAlways: false, defaultDeny: false },
        ];
        for (const s of shapes) t.emit(s);
        await Promise.all(shapes.map((s) => t.waitDecision(s.requestId)));
        return;
      }
      if (sk === 's:worker-self') {
        t.emit({
          t: 'request.opened',
          requestId: 'self-q-1',
          kind: 'question',
          title: 'Self session question',
          risk: {},
          questions: [{ id: 'q0', text: 'Self?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision('self-q-1');
        return;
      }
      if (sk === 's:worker-oos') {
        t.emit({
          t: 'request.opened',
          requestId: 'oos-fc-med',
          kind: 'file_change',
          title: 'Medium edit when only low/question allowed',
          risk: { writes: true },
          allowedDecisions: ['allow_once', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision('oos-fc-med');
        return;
      }
      if (sk === 's:worker-reply-guards') {
        t.emit({
          t: 'request.opened',
          requestId: 'rg-fc-1',
          kind: 'file_change',
          title: 'Check allow_session & native refusal',
          risk: { writes: true },
          allowedDecisions: ['allow_once', 'allow_session', 'deny', 'native'],
          allowAlways: true,
          defaultDeny: false,
        });
        await t.waitDecision('rg-fc-1');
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
        policy: {
          owners: ['fake:alice'],
          appointments: [
            {
              id: 'apt-wide',
              appointedBy: 'fake:alice',
              delegate: { sessionKey: 's:delegate' },
              scope: {
                sessions: ['s:worker-high', 's:worker-reply-guards'],
                kinds: ['tool_approval', 'file_change', 'question', 'elicitation'],
                maxRisk: 'medium',
              },
              timeoutMs: 30_000,
            },
            {
              id: 'apt-self',
              appointedBy: 'fake:alice',
              delegate: { sessionKey: 's:worker-self' },
              scope: { sessions: ['s:worker-self'], kinds: ['question'], maxRisk: 'low' },
              timeoutMs: 30_000,
            },
            {
              id: 'apt-low-only',
              appointedBy: 'fake:alice',
              delegate: { sessionKey: 's:delegate' },
              scope: { sessions: ['s:worker-oos'], kinds: ['question'], maxRisk: 'low' },
              timeoutMs: 30_000,
            },
          ],
        },
        agents: {
          worker: { harness: 'claude-code' },
          reviewer: { harness: 'claude-code' },
        },
        defaultAgent: 'worker',
        bindings: [
          {
            id: 'grp-bind',
            match: { channel: 'fake', conversation: 'grp-room' },
            on: 'dispatch',
            agent: 'worker',
          },
        ],
        backends: { be1: {} },
      },
    });

    const owner = await w.client();
    for (const sk of ['s:worker-high', 's:worker-self', 's:worker-oos', 's:observed-screen', 's:worker-reply-guards', 's:other-session']) {
      await owner.createSession({ sessionKey: sk, agent: 'worker' });
    }
    await owner.createSession({ sessionKey: 's:delegate', agent: 'reviewer' });
    ({ client: delegateClient } = await connectSessionClient(w, 's:delegate', 'reviewer'));
    const { client: otherSessionClient } = await connectSessionClient(w, 's:other-session', 'worker');

    // 2) Forbidden delegates refused at runtime `appointments.add`:
    //    - run:*
    await expect(
      owner.appointmentsAdd({
        delegate: { sessionKey: 'run:job-1' },
        scope: { agents: ['worker'], kinds: ['question'], maxRisk: 'low' },
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });

    //    - shared/group conversation (both `:group:` session keys and conversations with non-owner human participants)
    await expect(
      owner.appointmentsAdd({
        delegate: { sessionKey: 'fake:default:group:room-1' },
        scope: { agents: ['worker'], kinds: ['question'], maxRisk: 'low' },
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });

    await w.chat.inject({
      id: 'grp-msg-1',
      conversation: { id: 'grp-room', kind: 'group' },
      sender: { channelUserId: 'bob', evidence: 'platform_signed' },
      text: 'hello group from non-owner',
    });
    const groupSessionKey = 'fake:default:grp-room';
    await until(() => w.gw.hub.log.read(groupSessionKey, 0).some((e) => e.body.t === 'turn.completed'), 3000);
    await expect(
      owner.appointmentsAdd({
        delegate: { sessionKey: groupSessionKey },
        scope: { agents: ['worker'], kinds: ['question'], maxRisk: 'low' },
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });

    //    - isolated module session
    (w.gw as unknown as { moduleSessionIsolated: Map<string, boolean> }).moduleSessionIsolated.set('s:isolated-mod', true);
    await expect(
      owner.appointmentsAdd({
        delegate: { sessionKey: 's:isolated-mod' },
        scope: { agents: ['worker'], kinds: ['question'], maxRisk: 'low' },
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });

    //    - a followed terminal session is NOT a forbidden delegate (decision 68): first seed it, then appoint it
    await owner.input('s:observed-screen', 'open observed');
    await until(() => w.gw.hub.snapshot('s:observed-screen').pendingRequests.length === 1, 3000);
    const obsApt = await owner.appointmentsAdd({
      delegate: { sessionKey: 's:observed-screen' },
      scope: { sessions: ['s:nobody'], kinds: ['question'], maxRisk: 'low' },
    });
    await owner.appointmentsRemove(obsApt.id);

    // 3) Self-appointment by agent (session token), peer origin, and backend key all refused (`forbidden`).
    await expect(
      delegateClient.appointmentsAdd({
        delegate: { sessionKey: 's:delegate' },
        scope: { agents: ['worker'], kinds: ['question'], maxRisk: 'low' },
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });

    const agentOrigin: Origin = { kind: 'agent', principal: { id: 'agent:reviewer', labels: [] }, evidence: 'device_only', via: 'session:s:delegate', adapter: 'local' };
    const peerOrigin: Origin = { kind: 'peer', principal: { id: 'peer:ext-1', labels: [] }, evidence: 'platform_signed', via: 'peer:ext-1', adapter: 'external-mcp' };
    expect(
      w.gw.appointmentsAdd(agentOrigin, { delegate: { sessionKey: 's:delegate' }, scope: { agents: ['worker'], kinds: ['question'], maxRisk: 'low' } }),
    ).toMatchObject({ ok: false, code: 'forbidden' });
    expect(
      w.gw.appointmentsAdd(peerOrigin, { delegate: { sessionKey: 's:delegate' }, scope: { agents: ['worker'], kinds: ['question'], maxRisk: 'low' } }),
    ).toMatchObject({ ok: false, code: 'forbidden' });

    const be = await w.backend('be1');
    await expect(
      be.c.appointmentsAdd({
        delegate: { sessionKey: 's:delegate' },
        scope: { agents: ['worker'], kinds: ['question'], maxRisk: 'low' },
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(be.c.appointmentsList()).rejects.toMatchObject({ code: 'forbidden' });
    await expect(be.c.appointmentsRemove('apt-wide')).rejects.toMatchObject({ code: 'forbidden' });

    // 4) All 6 high-risk shapes stay human-only (never delegated to `s:delegate`).
    await owner.input('s:worker-high', 'run high risk');
    await until(() => w.gw.hub.snapshot('s:worker-high').pendingRequests.length === 6, 3000);
    for (const r of w.gw.hub.snapshot('s:worker-high').pendingRequests) {
      expect(r.resolver?.kind, `high-risk ${r.requestId} must be human-only`).toBe('human');
    }

    // 5) Answering own session (`delegate === asking`) refused & stays human-only.
    await owner.input('s:worker-self', 'ask self');
    await until(() => w.gw.hub.snapshot('s:worker-self').pendingRequests.length === 1, 3000);
    expect(w.gw.hub.snapshot('s:worker-self').pendingRequests[0]!.resolver?.kind).toBe('human');

    // 6) Out-of-scope kind & risk stay human-only.
    await owner.input('s:worker-oos', 'ask oos');
    await until(() => w.gw.hub.snapshot('s:worker-oos').pendingRequests.length === 1, 3000);
    expect(w.gw.hub.snapshot('s:worker-oos').pendingRequests[0]!.resolver?.kind).toBe('human');

    // Verify delegate was NEVER invoked for high-risk, self-session, or out-of-scope!
    expect(delegatePrompted).toEqual([]);

    // 7) Expired appointment is excluded from active list and does not match.
    const expApt = await owner.appointmentsAdd({
      id: 'apt-expiring',
      delegate: { sessionKey: 's:delegate' },
      scope: { sessions: ['s:other-session'], kinds: ['question'], maxRisk: 'low' },
      ttlMs: 1_000,
    });
    expect(expApt.expiresAt).toBeGreaterThan(Date.now());
    // Fast-expire it in SQLite to avoid sleeping 1s and verify it is no longer active.
    w.gw.records.db.prepare('UPDATE io_rules SET expires_at = ? WHERE id = ?').run(Date.now() - 10, 'apt-expiring');
    expect((await owner.appointmentsList()).appointments.some((a) => a.id === 'apt-expiring')).toBe(false);

    // 8) Answer-time refusals on the ordinary answer: `allow_session`, `native`, another session (`forbidden`), and
    //    revoked mid-review (`grant_expired`).
    await owner.input('s:worker-reply-guards', 'test reply guards');
    await until(() => delegatePrompted.some((p) => p.includes('Request ID: rg-fc-1')), 3000);
    const guardPrompt = delegatePrompted.find((p) => p.includes('Request ID: rg-fc-1'))!;
    expectNoToken(guardPrompt);
    const guardAsked = askedOf(guardPrompt);
    expect(guardAsked).toEqual({ sessionKey: 's:worker-reply-guards', requestId: 'rg-fc-1' });

    // Another session (no standing for this request) gets `forbidden`.
    await expect(
      otherSessionClient.command(answerCmd(guardAsked, { kind: 'allow_once' })),
    ).rejects.toMatchObject({ code: 'forbidden' });

    // `allow_session` and `native` get `decision_not_allowed`.
    await expect(
      delegateClient.command(answerCmd(guardAsked, { kind: 'allow_session' })),
    ).rejects.toMatchObject({ code: 'decision_not_allowed' });

    await expect(
      delegateClient.command(answerCmd(guardAsked, { kind: 'native', payload: { raw: true } })),
    ).rejects.toMatchObject({ code: 'decision_not_allowed' });

    // Revoking the appointment (its rule) mid-review immediately revokes the active grant and escalates to human
    // (`rule_revoked`), so a later answer gets `grant_expired` instead of stranding until timeout.
    await owner.appointmentsRemove('apt-wide');
    const escAfterRevoke = await untilAsync(async () => {
      const list = await owner.requestsList({ sessionKey: 's:worker-reply-guards' });
      return list.requests.find((r) => r.requestId === 'rg-fc-1' && r.waitState === 'open' && r.resolverKind === 'human') ?? false;
    }, 3000);
    expect(escAfterRevoke.passUp?.reason).toBe('rule_revoked');
    await expect(
      delegateClient.command(answerCmd(guardAsked, { kind: 'allow_once' })),
    ).rejects.toMatchObject({ code: 'grant_expired' });

    // 9) Host resolve callout returning `resolver.kind === 'agent'` for high-risk or self-session is refused server-side (`validateHostAgentResolver`).
    const hostCheckHigh = validateHostAgentResolver(
      w.gw.ioRules,
      {
        agentOfSession: (sk) => w.gw.records.agentOf(sk),
        hasPendingAgentPath: (d, a) => w.gw.requestWait.hasPendingAgentPath(d, a),
      },
      {
        kind: 'agent',
        sessionKey: 's:delegate',
        appointedBy: 'fake:alice',
        appointmentId: 'apt-low-only',
        timeoutMs: 10_000,
        kinds: ['question'],
        maxRisk: 'low',
      },
      {
        t: 'request.opened',
        requestId: 'vh-1',
        kind: 'tool_approval',
        title: 'Shell',
        risk: { writes: true },
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      },
      {
        sessionKey: 's:worker-oos',
        turnId: 't1',
        inputs: [],
        owner: 'fake:alice',
        replyRoute: { channel: 'local', account: 'default', conversationId: 's:worker-oos' },
        deliveries: [],
      },
    );
    expect(hostCheckHigh).toEqual({ ok: false, reason: 'high_risk_human_only' });
  });

  it('Cycles, mutual wait deadlock, depth overflow, ClientInput spoofing, and preface.ts rendering guards #RQ-8', async () => {
    // 1) ClientInput schema has no `delegationChain` property, and `prefaceContext` never renders `delegationChain`.
    expect('delegationChain' in ClientInput.properties).toBe(false);

    const sampleInput: InputRecord = {
      inputId: 'in-preface-1',
      origin: { kind: 'system', principal: { id: 'system:appointed', labels: ['system'] }, evidence: 'device_only', via: 'appointed', adapter: 'appointed' },
      content: [{ type: 'text', text: 'review' }],
      replyRoute: { channel: 'local', account: 'default', conversationId: 's:b' },
      channelContext: { channel: 'local' },
      delegationChain: ['s:a', 's:b'],
    };
    const prefacePairs = prefaceContext(sampleInput);
    expect(prefacePairs.some(([k, v]) => k === 'delegationChain' || v.includes('s:a'))).toBe(false);

    // 2) Real multi-session causal cycles (`A -> B -> A`, `A -> B -> C -> B`), simultaneous `A <-> B` mutual wait deadlock (`hasPendingAgentPath`), depth overflow (`> maxDelegationDepth`), and runtime ClientInput spoofing strip.
    let spoofCheckInput: InputRecord | undefined;
    const script: FakeTurnScript = async (t) => {
      const sk = sessionKeyOf(t);
      const text = promptTextOf(t);

      if (sk === 's:spoof-check') {
        spoofCheckInput = t.inputs[0];
        t.emit({ t: 'text.snapshot', text: 'checked spoof', final: true }, { audience: 'answer' });
        return;
      }

      if (sk === 's:cyc2-a' && text === 'start 2-hop') {
        t.emit({
          t: 'request.opened',
          requestId: 'c2-a',
          kind: 'question',
          title: 'A asks B',
          risk: {},
          questions: [{ id: 'q0', text: 'A?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision('c2-a');
        return;
      }
      if (sk === 's:cyc2-b' && text.includes('Request ID: c2-a')) {
        // B's review turn opens a question while B -> A appointment exists -> must detect A -> B -> A cycle and escalate to human!
        t.emit({
          t: 'request.opened',
          requestId: 'c2-b',
          kind: 'question',
          title: 'B asks A back',
          risk: {},
          questions: [{ id: 'q0', text: 'B?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision('c2-b');
        return;
      }

      // 3-hop cycle: A -> B -> C -> B
      if (sk === 's:cyc3-a' && text === 'start 3-hop') {
        t.emit({
          t: 'request.opened',
          requestId: 'c3-a',
          kind: 'question',
          title: '3-hop A asks B',
          risk: {},
          questions: [{ id: 'q0', text: 'A3?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision('c3-a');
        return;
      }
      if (sk === 's:cyc3-b' && text.includes('Request ID: c3-a')) {
        t.emit({
          t: 'request.opened',
          requestId: 'c3-b',
          kind: 'question',
          title: '3-hop B asks C',
          risk: {},
          questions: [{ id: 'q0', text: 'B3?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision('c3-b');
        return;
      }
      if (sk === 's:cyc3-c' && text.includes('Request ID: c3-b')) {
        // C's review turn has chain ['s:cyc3-a', 's:cyc3-b']; opening a request with C -> B appointment must refuse cycle (`A -> B -> C -> B`)!
        t.emit({
          t: 'request.opened',
          requestId: 'c3-c',
          kind: 'question',
          title: '3-hop C asks B back',
          risk: {},
          questions: [{ id: 'q0', text: 'C3?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision('c3-c');
        return;
      }

      // Simultaneous mutual wait deadlock: A waits on B while B (independent turn, empty delegationChain) opens a request with B -> A appointment!
      if (sk === 's:mut-a' && text === 'start mut-a') {
        t.emit({
          t: 'request.opened',
          requestId: 'mut-req-a',
          kind: 'question',
          title: 'Mutual A asks B',
          risk: {},
          questions: [{ id: 'q0', text: 'MA?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision('mut-req-a');
        return;
      }
      if (sk === 's:mut-b' && text === 'start mut-b-independent') {
        // Wait until mut-a is already `pending_agent` waiting on `s:mut-b`, then open a request on `s:mut-b`!
        await until(() => w.gw.requestWait.hasPendingAgentPath('s:mut-a', 's:mut-b'), 3000);
        t.emit({
          t: 'request.opened',
          requestId: 'mut-req-b',
          kind: 'question',
          title: 'Mutual B asks A concurrently',
          risk: {},
          questions: [{ id: 'q0', text: 'MB?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision('mut-req-b');
        return;
      }

      // Depth overflow (maxDelegationDepth = 2): d1 -> d2 works (effectiveChain ['s:dep-1']), then d2 -> d3 refused (effectiveChain ['s:dep-1', 's:dep-2'], len 2 >= 2)!
      if (sk === 's:dep-1' && text === 'start depth') {
        t.emit({
          t: 'request.opened',
          requestId: 'dep-r1',
          kind: 'question',
          title: 'Depth 1 asks 2',
          risk: {},
          questions: [{ id: 'q0', text: 'D1?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision('dep-r1');
        return;
      }
      if (sk === 's:dep-2' && text.includes('Request ID: dep-r1')) {
        t.emit({
          t: 'request.opened',
          requestId: 'dep-r2',
          kind: 'question',
          title: 'Depth 2 asks 3 (exceeds maxDelegationDepth)',
          risk: {},
          questions: [{ id: 'q0', text: 'D2?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision('dep-r2');
        return;
      }
    };

    // Daemon 1: maxDelegationDepth = 4 for 2-hop, 3-hop, and simultaneous mutual wait tests.
    const w = await daemon({
      script,
      raw: {
        policy: {
          owners: ['fake:alice'],
          maxDelegationDepth: 4,
          appointments: [
            { id: 'c2-ab', appointedBy: 'fake:alice', delegate: { sessionKey: 's:cyc2-b' }, scope: { sessions: ['s:cyc2-a'], kinds: ['question'], maxRisk: 'low' }, timeoutMs: 30_000 },
            { id: 'c2-ba', appointedBy: 'fake:alice', delegate: { sessionKey: 's:cyc2-a' }, scope: { sessions: ['s:cyc2-b'], kinds: ['question'], maxRisk: 'low' }, timeoutMs: 30_000 },
            { id: 'c3-ab', appointedBy: 'fake:alice', delegate: { sessionKey: 's:cyc3-b' }, scope: { sessions: ['s:cyc3-a'], kinds: ['question'], maxRisk: 'low' }, timeoutMs: 30_000 },
            { id: 'c3-bc', appointedBy: 'fake:alice', delegate: { sessionKey: 's:cyc3-c' }, scope: { sessions: ['s:cyc3-b'], kinds: ['question'], maxRisk: 'low' }, timeoutMs: 30_000 },
            { id: 'c3-cb', appointedBy: 'fake:alice', delegate: { sessionKey: 's:cyc3-b' }, scope: { sessions: ['s:cyc3-c'], kinds: ['question'], maxRisk: 'low' }, timeoutMs: 30_000 },
            { id: 'mut-ab', appointedBy: 'fake:alice', delegate: { sessionKey: 's:mut-b' }, scope: { sessions: ['s:mut-a'], kinds: ['question'], maxRisk: 'low' }, timeoutMs: 30_000 },
            { id: 'mut-ba', appointedBy: 'fake:alice', delegate: { sessionKey: 's:mut-a' }, scope: { sessions: ['s:mut-b'], kinds: ['question'], maxRisk: 'low' }, timeoutMs: 30_000 },
          ],
        },
        agents: { worker: { harness: 'claude-code' } },
        defaultAgent: 'worker',
      },
    });
    const owner = await w.client();

    // Runtime anti-spoofing: a ClientInput carrying an extra `delegationChain` field is stripped by Gateway and never reaches Lane!
    await owner.command({
      type: 'input',
      sessionKey: 's:spoof-check',
      mode: 'queue',
      input: {
        content: [{ type: 'text', text: 'spoof attempt' }],
        delegationChain: ['s:cyc2-b'],
      } as unknown as { content: [{ type: 'text'; text: string }] },
    });
    await until(() => spoofCheckInput !== undefined, 3000);
    expect(spoofCheckInput!.delegationChain).toBeUndefined();

    // 2-hop cycle: A -> B -> A
    await owner.input('s:cyc2-a', 'start 2-hop');
    await until(() => w.gw.hub.snapshot('s:cyc2-b').pendingRequests.length === 1, 4000);
    expect(w.gw.hub.snapshot('s:cyc2-b').pendingRequests[0]).toMatchObject({
      requestId: 'c2-b',
      resolver: expect.objectContaining({ kind: 'human' }),
    });
    expect(
      w.gw.hub.log
        .read('s:cyc2-b', 0)
        .some((e) => e.body.t === 'notice' && e.body.code === 'request_appointed_escalated' && e.body.message.includes('delegation_cycle')),
    ).toBe(true);

    // 3-hop cycle: A -> B -> C -> B
    await owner.input('s:cyc3-a', 'start 3-hop');
    await until(() => w.gw.hub.snapshot('s:cyc3-c').pendingRequests.length === 1, 4000);
    expect(w.gw.hub.snapshot('s:cyc3-c').pendingRequests[0]).toMatchObject({
      requestId: 'c3-c',
      resolver: expect.objectContaining({ kind: 'human' }),
    });
    expect(
      w.gw.hub.log
        .read('s:cyc3-c', 0)
        .some((e) => e.body.t === 'notice' && e.body.code === 'request_appointed_escalated' && e.body.message.includes('delegation_cycle')),
    ).toBe(true);

    // Simultaneous mutual wait deadlock: A <-> B (`hasPendingAgentPath`)
    await owner.input('s:mut-b', 'start mut-b-independent');
    await owner.input('s:mut-a', 'start mut-a');
    await until(() => w.gw.hub.snapshot('s:mut-b').pendingRequests.length === 1, 4000);
    expect(w.gw.requestWait.hasPendingAgentPath('s:mut-a', 's:mut-b')).toBe(true);
    expect(w.gw.hub.snapshot('s:mut-b').pendingRequests[0]).toMatchObject({
      requestId: 'mut-req-b',
      resolver: expect.objectContaining({ kind: 'human' }),
    });
    expect(
      w.gw.hub.log
        .read('s:mut-b', 0)
        .some((e) => e.body.t === 'notice' && e.body.code === 'request_appointed_escalated' && e.body.message.includes('delegation_cycle')),
    ).toBe(true);

    // Daemon 2: maxDelegationDepth = 2 -> `s:dep-1 -> s:dep-2` succeeds, `s:dep-2 -> s:dep-3` refused and escalated to human!
    const wDepth = await daemon({
      script,
      raw: {
        policy: {
          owners: ['fake:alice'],
          maxDelegationDepth: 2,
          appointments: [
            { id: 'dep-12', appointedBy: 'fake:alice', delegate: { sessionKey: 's:dep-2' }, scope: { sessions: ['s:dep-1'], kinds: ['question'], maxRisk: 'low' }, timeoutMs: 30_000 },
            { id: 'dep-23', appointedBy: 'fake:alice', delegate: { sessionKey: 's:dep-3' }, scope: { sessions: ['s:dep-2'], kinds: ['question'], maxRisk: 'low' }, timeoutMs: 30_000 },
          ],
        },
        agents: { worker: { harness: 'claude-code' } },
        defaultAgent: 'worker',
      },
    });
    const ownerDepth = await wDepth.client();
    await ownerDepth.input('s:dep-1', 'start depth');
    await until(() => wDepth.gw.hub.snapshot('s:dep-2').pendingRequests.length === 1, 4000);
    expect(wDepth.gw.hub.snapshot('s:dep-2').pendingRequests[0]).toMatchObject({
      requestId: 'dep-r2',
      resolver: expect.objectContaining({ kind: 'human' }),
    });
    expect(
      wDepth.gw.hub.log
        .read('s:dep-2', 0)
        .some((e) => e.body.t === 'notice' && e.body.code === 'request_appointed_escalated' && e.body.message.includes('delegation_depth_exceeded')),
    ).toBe(true);
    // `s:dep-3` was never invoked.
    expect(wDepth.gw.hub.log.read('s:dep-3', 0)).toEqual([]);
  });

  it('An agent configured with the old reply_appointed_request tool gets answer_request, no token, and answers with it; neither tool is in default tools/list (CF-6, decision 86) #IR-3 #RQ-8', async () => {
    const workerDecisions: Decision[] = [];
    const seenDefaultTools: string[][] = [];
    const seenOptInTools: string[][] = [];
    const delegatePrompts: string[] = [];
    let mcpReplyResult: { isError: boolean; text: string } | undefined;

    const script: FakeTurnScript = async (t) => {
      const sk = sessionKeyOf(t);
      const text = promptTextOf(t);
      if (sk === 's:default-agent') {
        const sess = w.harness.sessions.find((s) => s.args.sessionKey === 's:default-agent')!;
        seenDefaultTools.push(await mcpTools(sess.args.mcp));
        t.emit({ t: 'text.snapshot', text: 'checked default tools', final: true }, { audience: 'answer' });
        return;
      }
      if (sk === 's:worker-mcp') {
        t.emit({
          t: 'request.opened',
          requestId: 'mcp-q-1',
          kind: 'question',
          title: 'MCP opt-in reply question',
          risk: {},
          questions: [{ id: 'q0', text: 'Confirm?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        const d = await t.waitDecision('mcp-q-1');
        workerDecisions.push(d);
        t.emit({ t: 'text.snapshot', text: 'mcp answered', final: true }, { audience: 'answer' });
        return;
      }
      if (sk === 's:delegate-mcp') {
        delegatePrompts.push(text);
        const sess = w.harness.sessions.find((s) => s.args.sessionKey === 's:delegate-mcp')!;
        seenOptInTools.push(await mcpTools(sess.args.mcp));
        const asked = askedOf(text);
        mcpReplyResult = await mcpCall(
          sess.args.mcp,
          'answer_request',
          {
            session_key: asked.sessionKey,
            request_id: asked.requestId,
            action: 'answer',
            decision: { kind: 'answer', answers: { q0: 'confirmed-via-mcp' } },
            note: 'Answered via answer_request MCP tool',
          },
          'toolu_mcp_reply_1',
        );
        t.emit({ t: 'text.snapshot', text: 'done via mcp', final: true }, { audience: 'answer' });
      }
    };

    const w = await daemon({
      script,
      raw: {
        outputTools: true,
        policy: {
          owners: ['fake:alice'],
          appointments: [
            {
              id: 'apt-mcp',
              appointedBy: 'fake:alice',
              delegate: { sessionKey: 's:delegate-mcp' },
              scope: { sessions: ['s:worker-mcp'], kinds: ['question'], maxRisk: 'low' },
              timeoutMs: 30_000,
            },
          ],
        },
        agents: {
          worker: { harness: 'claude-code' },
          defaultReviewer: { harness: 'claude-code', tools: true },
          // An older config naming the removed tool still loads: the name stands for `answer_request`.
          mcpReviewer: { harness: 'claude-code', tools: ['reply_appointed_request'] },
        },
        defaultAgent: 'worker',
      },
    });

    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:default-agent', agent: 'defaultReviewer' });
    await owner.createSession({ sessionKey: 's:worker-mcp', agent: 'worker' });
    await owner.createSession({ sessionKey: 's:delegate-mcp', agent: 'mcpReviewer' });

    // A default agent sees neither `reply_appointed_request` nor the opt-in `answer_request` in `tools/list` (`CF-6`).
    await owner.input('s:default-agent', 'check tools');
    await until(() => seenDefaultTools.length === 1, 3000);
    expect(seenDefaultTools[0]).not.toContain('reply_appointed_request');
    expect(seenDefaultTools[0]).not.toContain('answer_request');

    // The agent configured with `reply_appointed_request` sees `answer_request` (and not the old name), its prompt
    // carries no token and names `answer_request`, and it settles `s:worker-mcp`'s request end-to-end with it.
    await owner.input('s:worker-mcp', 'ask mcp delegate');
    await until(() => workerDecisions.length === 1 && mcpReplyResult !== undefined, 5000);
    expect(seenOptInTools[0]).toEqual(['answer_request']);
    expectNoToken(delegatePrompts[0]!);
    expect(delegatePrompts[0]).toContain('[IO Rule Agent Review — rule legacy:appoint:apt-mcp step 0, authorized by fake:alice]');
    expect(delegatePrompts[0]).toContain('answer_request');
    expect(mcpReplyResult?.isError).toBe(false);
    expect(JSON.parse(mcpReplyResult!.text)).toEqual({
      ok: true,
      action: 'answer',
      sessionKey: 's:worker-mcp',
      requestId: 'mcp-q-1',
      settled: true,
    });
    expect(workerDecisions[0]).toEqual({ kind: 'answer', answers: { q0: 'confirmed-via-mcp' } });
    const resolved = w.gw.hub.log
      .read('s:worker-mcp', 0)
      .find((e) => e.body.t === 'request.resolved' && (e.body as BodyOf<'request.resolved'>).requestId === 'mcp-q-1')
      ?.body as BodyOf<'request.resolved'>;
    expect(resolved.by).toMatchObject({ kind: 'agent', where: 'rule:legacy:appoint:apt-mcp', ruleId: 'legacy:appoint:apt-mcp', appointmentId: 'apt-mcp' });
  });

  it('Two-slot Gateway.stop({ handover: true }) passes up open pending_agent requests with reason host_handover #RQ-8 #RS-7 #TS-7', async () => {
    let delegateStarted = false;
    const script: FakeTurnScript = async (t) => {
      const sk = sessionKeyOf(t);
      if (sk === 's:worker-ho') {
        t.emit({
          t: 'request.opened',
          requestId: 'ho-req-1',
          kind: 'file_change',
          title: 'Handover pending edit',
          risk: { writes: true },
          allowedDecisions: ['allow_once', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision('ho-req-1');
        return;
      }
      if (sk === 's:delegate-ho') {
        delegateStarted = true;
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
        policy: {
          owners: ['fake:alice'],
          appointments: [
            {
              id: 'apt-ho',
              appointedBy: 'fake:alice',
              delegate: { sessionKey: 's:delegate-ho' },
              scope: { sessions: ['s:worker-ho'], kinds: ['file_change'], maxRisk: 'medium' },
              timeoutMs: 60_000,
            },
          ],
        },
        agents: {
          worker: { harness: 'claude-code' },
          reviewer: { harness: 'claude-code' },
        },
        defaultAgent: 'worker',
      },
    });

    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:worker-ho', agent: 'worker' });
    await owner.createSession({ sessionKey: 's:delegate-ho', agent: 'reviewer' });

    await owner.input('s:worker-ho', 'open handover req');
    await until(() => delegateStarted, 4000);
    const beforeStop = await owner.requestsList({ sessionKey: 's:worker-ho' });
    expect(beforeStop.requests[0]).toMatchObject({
      requestId: 'ho-req-1',
      waitState: 'pending_agent',
      resolverKind: 'agent',
    });

    // Perform two-slot handover stop!
    const stopRes = await w.gw.stop({ handover: true });
    expect(stopRes.clean).toBe(true);

    // Inspect durable SQLite log & request_wait_state after handover stop.
    const { SqliteSessionLog } = await import('@agents-io/session');
    const log = new SqliteSessionLog({ path: w.config.logPath });
    try {
      const opened = log
        .read('s:worker-ho', 0)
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
        .get('s:worker-ho', 'ho-req-1') as { state: string; pass_up_reason: string | null };
      expect(row).toEqual({
        state: 'open',
        pass_up_reason: 'host_handover',
      });
    } finally {
      log.close();
    }
  });

  it('Non-owner restricted turns stay auto(deny) and guest questions stay addressed to guest even with agent-scoped appointment #RQ-8', async () => {
    const guestDecisions: Array<{ id: string; decision: Decision }> = [];
    let delegateInvoked = false;

    const script: FakeTurnScript = async (t) => {
      const sk = sessionKeyOf(t);
      const text = promptTextOf(t);
      if (sk === 's:delegate') {
        delegateInvoked = true;
        t.emit({ t: 'text.snapshot', text: 'unexpected delegate run', final: true }, { audience: 'answer' });
        return;
      }
      if (text.includes('try-file-change')) {
        t.emit({
          t: 'request.opened',
          requestId: 'guest-fc-1',
          kind: 'file_change',
          title: 'Guest write attempt',
          risk: { writes: true },
          allowedDecisions: ['allow_once', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        const d = await t.waitDecision('guest-fc-1');
        guestDecisions.push({ id: 'guest-fc-1', decision: d });
        t.emit({ t: 'text.snapshot', text: `fc:${d.kind}`, final: true }, { audience: 'answer' });
        return;
      }
      if (text.includes('try-question')) {
        t.emit({
          t: 'request.opened',
          requestId: 'guest-q-1',
          kind: 'question',
          title: 'Guest-addressed question',
          risk: {},
          questions: [{ id: 'q0', text: 'What color?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        const d = await t.waitDecision('guest-q-1');
        guestDecisions.push({ id: 'guest-q-1', decision: d });
        t.emit({ t: 'text.snapshot', text: `q:${d.kind}`, final: true }, { audience: 'answer' });
        return;
      }
      t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
    };

    const w = await daemon({
      script,
      policy: {
        identify: async (a) => {
          if (a.channelUserId === 'bob') return { kind: 'human', principal: { id: 'fake:bob', labels: ['guest'] } };
          if (a.channelUserId === 'alice') return { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] } };
          return { kind: 'human', principal: null };
        },
      },
      raw: {
        policy: {
          owners: ['fake:alice'],
          appointments: [
            {
              id: 'apt-worker-all',
              appointedBy: 'fake:alice',
              delegate: { sessionKey: 's:delegate' },
              scope: { agents: ['worker'], kinds: ['file_change', 'tool_approval', 'question'], maxRisk: 'medium' },
              timeoutMs: 30_000,
            },
          ],
        },
        bindings: [
          {
            id: 'bob-fake',
            match: { channel: 'fake', principal: 'fake:bob' },
            on: 'dispatch',
            agent: 'worker',
            session: { key: 's:bob-guest' },
          },
        ],
        agents: {
          worker: { harness: 'claude-code' },
          reviewer: { harness: 'claude-code' },
        },
        defaultAgent: 'worker',
      },
    });
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:delegate', agent: 'reviewer' });

    // 1) Non-owner guest DM triggers file_change in defaultPolicy's restricted profile -> must stay auto(deny), NEVER routed to s:delegate!
    await w.chat.inject({
      id: 'guest-msg-1',
      sender: { channelUserId: 'bob', evidence: 'platform_signed' },
      conversation: { id: 'dm-bob', kind: 'dm' },
      text: 'try-file-change',
    });
    await until(() => guestDecisions.some((d) => d.id === 'guest-fc-1'), 4000);
    expect(guestDecisions.find((d) => d.id === 'guest-fc-1')?.decision).toEqual({
      kind: 'deny',
      message: 'not allowed in restricted profile',
    });

    // 2) Non-owner guest DM triggers question -> must remain human resolver addressed ONLY to fake:bob (not hijacked to s:delegate)!
    await w.chat.inject({
      id: 'guest-msg-2',
      sender: { channelUserId: 'bob', evidence: 'platform_signed' },
      conversation: { id: 'dm-bob', kind: 'dm' },
      text: 'try-question',
    });
    await until(() => w.gw.hub.snapshot('s:bob-guest').pendingRequests.some((r) => r.requestId === 'guest-q-1'), 4000);
    const guestOpenReq = w.gw.hub.snapshot('s:bob-guest').pendingRequests.find((r) => r.requestId === 'guest-q-1');
    expect(guestOpenReq?.resolver).toEqual({
      kind: 'human',
      principals: ['fake:bob'],
      routes: ['fake:default:dm-bob'],
    });
    expect(delegateInvoked).toBe(false);
  });

  it('Invalid host resolve agent resolver falls back to human without re-delegating, and valid host escalate principals are expanded on the ordinary pass-on #IR-3 #IR-5 #RQ-8', async () => {
    let delegateInvoked = false;
    let delegateClient!: LocalClient;
    let mode: 'invalid-host' | 'valid-host-expand' = 'invalid-host';

    const script: FakeTurnScript = async (t) => {
      const sk = sessionKeyOf(t);
      const text = promptTextOf(t);
      if (sk === 's:worker-host') {
        const reqId = text.includes('second') ? 'host-req-2' : 'host-req-1';
        t.emit({
          t: 'request.opened',
          requestId: reqId,
          kind: 'question',
          title: `Host callout test ${reqId}`,
          risk: {},
          questions: [{ id: 'q0', text: 'Proceed?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision(reqId);
        t.emit({ t: 'text.snapshot', text: `resolved ${reqId}`, final: true }, { audience: 'answer' });
        return;
      }
      if (sk === 's:delegate-host') {
        delegateInvoked = true;
        expectNoToken(text);
        await delegateClient.command(passOnCmd(askedOf(text), 'Passing up to check expanded owner principals'));
        t.emit({ t: 'text.snapshot', text: 'passed up', final: true }, { audience: 'answer' });
      }
    };

    const dmBot = new FakeChannel('dm-bot', defaultChannelCaps);
    const w = await daemon({
      script,
      moreChannels: [dmBot],
      raw: {
        policy: {
          owners: ['fake:alice', 'dm-bot:alice'],
          appointments: [
            {
              id: 'apt-valid-host',
              appointedBy: 'fake:alice',
              delegate: { sessionKey: 's:delegate-host' },
              scope: { sessions: ['s:worker-host'], kinds: ['question'], maxRisk: 'low' },
              timeoutMs: 30_000,
            },
          ],
        },
        agents: { worker: { harness: 'claude-code' }, reviewer: { harness: 'claude-code' } },
        defaultAgent: 'worker',
      },
    });
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:worker-host', agent: 'worker' });
    await owner.createSession({ sessionKey: 's:delegate-host', agent: 'reviewer' });
    ({ client: delegateClient } = await connectSessionClient(w, 's:delegate-host', 'reviewer'));

    const h = await w.host({ callouts: ['resolve'] });
    h.onRequest('policy', () => {
      if (mode === 'invalid-host') {
        // Invalid appointmentId even though `apt-valid-host` is active and matches `s:worker-host`!
        return {
          kind: 'agent',
          sessionKey: 's:delegate-host',
          appointedBy: 'fake:alice',
          appointmentId: 'apt-nonexistent',
          timeoutMs: 10_000,
          kinds: ['question'],
          maxRisk: 'low',
        };
      }
      // Valid agent resolver with unexpanded escalate principals (only `fake:alice`, missing `dm-bot:alice` and `local:me`).
      return {
        kind: 'agent',
        sessionKey: 's:delegate-host',
        appointedBy: 'fake:alice',
        appointmentId: 'apt-valid-host',
        timeoutMs: 10_000,
        kinds: ['question'],
        maxRisk: 'low',
        escalate: { kind: 'human', principals: ['fake:alice'], routes: [] },
      };
    });

    // 1) Invalid host agent resolver -> must fall back to human, NOT match `apt-valid-host`!
    await owner.input('s:worker-host', 'first');
    await until(() => w.gw.hub.snapshot('s:worker-host').pendingRequests.some((r) => r.requestId === 'host-req-1'), 4000);
    const req1 = w.gw.hub.snapshot('s:worker-host').pendingRequests.find((r) => r.requestId === 'host-req-1');
    expect(req1?.resolver?.kind).toBe('human');
    expect(delegateInvoked).toBe(false);

    // Resolve first request to finish turn 1.
    await owner.command({
      type: 'resolve',
      sessionKey: 's:worker-host',
      requestId: 'host-req-1',
      decision: { kind: 'answer', answers: { q0: 'yes' } },
    });
    await until(() => w.gw.hub.log.read('s:worker-host', 0).filter((e) => e.body.t === 'turn.completed').length === 1, 4000);

    // 2) Valid host agent resolver with custom `escalate` -> owner principals must be expanded on pass-up!
    mode = 'valid-host-expand';
    await owner.input('s:worker-host', 'second');
    const escalated = await until(() => {
      const r = w.gw.hub.snapshot('s:worker-host').pendingRequests.find((p) => p.requestId === 'host-req-2');
      return r?.resolver?.kind === 'human' ? r : undefined;
    }, 5000);
    expect(delegateInvoked).toBe(true);
    expect(escalated.resolver?.kind).toBe('human');
    if (escalated.resolver?.kind === 'human') {
      expect(escalated.resolver.principals).toEqual(expect.arrayContaining(['fake:alice', 'dm-bot:alice']));
    }
  });

  it('IO rule agent escalation on the ordinary pass-on emits a single consistent RequestChangeEvent (no contradictory agent/open event) #IR-3 #RQ-8', async () => {
    let delegateClient!: LocalClient;
    const changeEvents: RequestChangeEvent[] = [];

    const script: FakeTurnScript = async (t) => {
      const sk = sessionKeyOf(t);
      const text = promptTextOf(t);
      if (sk === 's:worker-rce') {
        t.emit({
          t: 'request.opened',
          requestId: 'rce-req-1',
          kind: 'question',
          title: 'Single-event escalation check',
          risk: {},
          questions: [{ id: 'q0', text: 'Confirm?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision('rce-req-1');
        return;
      }
      if (sk === 's:delegate-rce') {
        expectNoToken(text);
        await delegateClient.command(passOnCmd(askedOf(text), 'Needs owner confirmation'));
      }
    };

    const w = await daemon({
      script,
      raw: {
        policy: {
          owners: ['fake:alice'],
          appointments: [
            {
              id: 'apt-rce',
              appointedBy: 'fake:alice',
              delegate: { sessionKey: 's:delegate-rce' },
              scope: { sessions: ['s:worker-rce'], kinds: ['question'], maxRisk: 'low' },
              timeoutMs: 30_000,
            },
          ],
        },
        agents: { worker: { harness: 'claude-code' }, reviewer: { harness: 'claude-code' } },
        defaultAgent: 'worker',
      },
    });
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:worker-rce', agent: 'worker' });
    await owner.createSession({ sessionKey: 's:delegate-rce', agent: 'reviewer' });
    ({ client: delegateClient } = await connectSessionClient(w, 's:delegate-rce', 'reviewer'));

    const ownerOrigin: Origin = { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'platform_signed' };
    const unsub = w.gw.onRequestChange(ownerOrigin, (ev) => {
      const reqId = ev.type === 'opened' ? ev.request.requestId : ev.requestId;
      if (ev.sessionKey === 's:worker-rce' && reqId === 'rce-req-1') changeEvents.push(ev);
    });
    cleanups.push(unsub);

    await owner.input('s:worker-rce', 'trigger');
    await until(
      () => changeEvents.some((e) => e.type === 'opened' && e.request.waitState === 'open' && e.request.resolverKind === 'human'),
      5000,
    );

    const openedEvents = changeEvents.filter((e): e is Extract<RequestChangeEvent, { type: 'opened' }> => e.type === 'opened');
    // Must never emit a contradictory event with `waitState: 'open'` and `resolverKind: 'agent'` (or both `appointed` and `passUp`).
    expect(openedEvents.some((e) => e.request.waitState === 'open' && e.request.resolverKind === 'agent')).toBe(false);
    expect(openedEvents.some((e) => e.request.appointed !== undefined && e.request.passUp !== undefined)).toBe(false);
    // Exactly one human-escalated `'opened'` event with `passUp` set.
    const humanEscalated = openedEvents.filter((e) => e.request.waitState === 'open' && e.request.resolverKind === 'human');
    expect(humanEscalated).toHaveLength(1);
    expect(humanEscalated[0]!.request.passUp).toMatchObject({
      by: 's:delegate-rce',
      reason: 'agent_pass_up',
      note: 'Needs owner confirmation',
    });
    expect(humanEscalated[0]!.request.appointed).toBeUndefined();
  });

  it('Hardening: the ordinary answer validates the delegate session, idle overturn ignores unrelated later turn, and CLI help documents rules/requests/answer and no longer appoint or request reply #IR-3 #RQ-8', async () => {
    let delegatePrompt: string | undefined;
    let releaseLaterTurn!: () => void;
    const laterTurnBlocker = new Promise<void>((r) => {
      releaseLaterTurn = r;
    });
    let laterTurnAborted = false;
    let laterTurnStarted = false;

    const script: FakeTurnScript = async (t) => {
      const sk = sessionKeyOf(t);
      const text = promptTextOf(t);
      if (sk === 's:worker-hard') {
        if (text.includes('unrelated-later')) {
          laterTurnStarted = true;
          await Promise.race([
            laterTurnBlocker,
            new Promise<void>((r) => {
              t.signal.addEventListener(
                'abort',
                () => {
                  laterTurnAborted = true;
                  r();
                },
                { once: true },
              );
            }),
          ]);
          t.emit({ t: 'text.snapshot', text: 'later done', final: true }, { audience: 'answer' });
          return;
        }
        t.emit({
          t: 'request.opened',
          requestId: 'hard-req-1',
          kind: 'question',
          title: 'Delegate validation test',
          risk: {},
          questions: [{ id: 'q0', text: 'OK?' }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        await t.waitDecision('hard-req-1');
        return;
      }
      if (sk === 's:delegate-hard') {
        delegatePrompt = text;
        await new Promise<void>((r) => t.signal.addEventListener('abort', () => r(), { once: true }));
      }
    };

    const w = await daemon({
      script,
      raw: {
        policy: {
          owners: ['fake:alice'],
          appointments: [
            {
              id: 'apt-hard',
              appointedBy: 'fake:alice',
              delegate: { sessionKey: 's:delegate-hard' },
              scope: { sessions: ['s:worker-hard'], kinds: ['question'], maxRisk: 'low' },
              timeoutMs: 30_000,
            },
          ],
        },
        agents: { worker: { harness: 'claude-code' }, reviewer: { harness: 'claude-code' } },
        defaultAgent: 'worker',
      },
    });
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:worker-hard', agent: 'worker' });
    await owner.createSession({ sessionKey: 's:delegate-hard', agent: 'reviewer' });

    // 1) If the delegate becomes shared/isolated while its grant is active, its ordinary answer returns `forbidden`.
    const { client: delegateClient } = await connectSessionClient(w, 's:delegate-hard', 'reviewer');
    await owner.input('s:worker-hard', 'open question');
    await until(() => delegatePrompt !== undefined, 4000);
    expectNoToken(delegatePrompt!);
    const hardAsked = askedOf(delegatePrompt!);
    expect(hardAsked).toEqual({ sessionKey: 's:worker-hard', requestId: 'hard-req-1' });
    // Simulate a non-owner human entering `s:delegate-hard`, making it a shared session.
    w.gw.hub.append('s:delegate-hard', {
      ts: Date.now(),
      level: 'primary',
      audience: 'conversation',
      durability: 'durable',
      visibility: 'participants',
      body: {
        t: 'input.admitted',
        inputId: 'guest-shared-in',
        disposition: 'queued',
        input: {
          inputId: 'guest-shared-in',
          origin: { kind: 'human', principal: { id: 'fake:stranger', labels: [] }, evidence: 'platform_signed' },
          content: [{ type: 'text', text: 'hi' }],
          replyRoute: { channel: 'fake', account: 'default', conversationId: 's:delegate-hard' },
          channelContext: { channel: 'fake' },
        },
      },
    });
    // Both the engine call every answering tool ends in and the session-token RPC refuse it.
    const directReply = await w.gw.ioRuleEngine.resolveFromSessionCaller('s:delegate-hard', {
      type: 'resolve',
      sessionKey: hardAsked.sessionKey,
      requestId: hardAsked.requestId,
      decision: { kind: 'answer', answers: { q0: 'yes' } },
      note: 'should be forbidden',
    });
    expect(directReply).toMatchObject({ ok: false, code: 'forbidden' });
    await expect(
      delegateClient.command(answerCmd(hardAsked, { kind: 'answer', answers: { q0: 'yes' } }, 'should be forbidden')),
    ).rejects.toMatchObject({ code: 'forbidden' });

    // Preempt the request as owner to finish turn 1.
    await owner.command({
      type: 'resolve',
      sessionKey: 's:worker-hard',
      requestId: 'hard-req-1',
      decision: { kind: 'answer', answers: { q0: 'owner-answer' } },
    });
    await until(() => w.gw.hub.log.read('s:worker-hard', 0).filter((e) => e.body.t === 'turn.completed').length === 1, 4000);

    // 2) Overturn of an idle appointed decision (`turnId === undefined`) while an unrelated later turn is running
    //    must NOT interrupt the unrelated turn and must report `post_hoc_correction_only`!
    w.gw.ioRuleEngine.recordAgentDecision({
      sessionKey: 's:worker-hard',
      requestId: 'idle-req-1',
      decision: { kind: 'allow_once' },
      by: {
        kind: 'agent',
        id: 'agent:reviewer',
        where: 'rule:legacy:appoint:apt-hard',
        ruleId: 'legacy:appoint:apt-hard',
        appointedBy: 'fake:alice',
        appointmentId: 'apt-hard',
      },
      decidedAt: Date.now() - 1000,
    });
    await owner.input('s:worker-hard', 'unrelated-later');
    await until(() => laterTurnStarted, 4000);

    const overturnRes = await owner.requestsOverturn({
      sessionKey: 's:worker-hard',
      requestId: 'idle-req-1',
      decision: { kind: 'deny', message: 'post-hoc denial' },
      note: 'post-hoc denial',
      interrupt: true,
    });
    expect(overturnRes.overturnStatus).toBe('post_hoc_correction_only');
    expect(laterTurnAborted).toBe(false);
    releaseLaterTurn();

    // 3) A config appointment's rule with an override row having `revoked_at = NULL` stays enabled
    //    (`override?.revoked_at == null`); rows carry no appointment mark any more (decision 86).
    w.gw.records.db
      .prepare(
        `INSERT OR REPLACE INTO io_rules
         (id, source, label, enabled, priority, on_json, when_json, steps_json, created_by, created_at, expires_at, revoked_at, revoked_by, legacy_appointment_id)
         VALUES (?, 'legacy', NULL, 1, 0, '["request"]', '{"sessions":["s:worker-hard"],"kinds":["question"],"maxRisk":"low"}', '[{"after":0,"target":{"kind":"agent","sessionKey":"s:delegate-hard"},"standing":"answer","timeout":30000}]', 'fake:alice', 0, NULL, NULL, NULL, NULL)`,
      )
      .run('legacy:appoint:apt-hard');
    expect((await owner.rulesList()).rules.some((r) => r.id === 'legacy:appoint:apt-hard' && r.enabled)).toBe(true);
    expect((await owner.appointmentsList({ includeAll: false })).appointments.some((a) => a.id === 'apt-hard' && a.enabled)).toBe(true);

    // 4) CLI help: `aio appoint` and `aio request reply` are gone (decision 86); `aio rules`, `aio requests`
    //    (`--by-agent` + `overturn` + `--revoke-rule`) and the ordinary `aio answer` (`--pass-on`) are documented.
    const help = await cli(['help']);
    expect(help.out).not.toMatch(/aio appoint\b/);
    expect(help.out).not.toContain('aio request reply');
    expect(help.out).not.toMatch(/^ {2}aio request\s/m);
    expect(help.out).toContain('aio rules');
    expect(help.out).toContain('aio requests');
    expect(help.out).toContain('aio answer');
    expect(commandHelp('appoint')).toBeUndefined();
    expect(commandHelp('request')).toBeUndefined();
    const rulesHelp = commandHelp('rules');
    expect(rulesHelp).toContain('aio rules');
    expect(rulesHelp).toContain('add');
    const requestsHelp = commandHelp('requests');
    expect(requestsHelp).toContain('--by-agent');
    expect(requestsHelp).toContain('overturn');
    expect(requestsHelp).toContain('--revoke-rule');
    const answerHelp = commandHelp('answer');
    expect(answerHelp).toContain('aio answer');
    expect(answerHelp).toContain('--pass-on');
  });
});
