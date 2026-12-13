import { createServer } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BodyOf, ChannelCaps, Decision, FeedDelivery, OpenRequest, ParkedRequest, RequestChangeEvent } from '@agents-io/protocol';
import { FakeChannel, defaultChannelCaps, type FakeTurnScript } from '@agents-io/testkit';
import { CommandError, configTable, FEATURES } from '@agents-io/kernel';
import { withdrawLeftoverRequestsFromLog } from '@agents-io/session';
import { resolveConfig } from '../src/defaults.js';
import { formatDeliveryLines, formatRequestLines } from '../src/cli.js';
import { cli } from './cli-helpers.js';
import { cleanups, daemon, tmp, until } from './helpers.js';

const questionActionId = (sessionKey: string, requestId: string): string =>
  `ask:${Buffer.from(JSON.stringify([sessionKey, requestId])).toString('base64url')}`;

const NO_BUTTONS_NO_EDIT_CAPS: ChannelCaps = {
  ...defaultChannelCaps,
  buttons: false,
  edit: false,
  approvals: 'none',
  defaultTier: 'full',
};

const ctx = (dir: string) => ({ env: {}, baseDir: dir, cwd: dir });

describe('waiting requests: config validation, policy precedence, CLI, all 5 late-answer gates, defaults, and run:* expiry (Part A)', () => {
  it('validates policy.requests, agents.<name>.requests, and bindings[].requests config constraints #RQ-7', () => {
    const d = tmp();
    const ok = resolveConfig(
      {
        dataDir: d,
        cwd: d,
        policy: {
          owners: ['fake:alice'],
          requests: { remindAfterMs: [500, 1500], expireAfterMs: 3000, questionDefaultAfterMs: 1000 },
        },
        agents: {
          main: {
            harness: 'claude-code',
            requests: { remindAfterMs: [300, 800], expireAfterMs: 2000, questionDefaultAfterMs: 1000 },
          },
        },
        bindings: [
          {
            id: 'fast-dm',
            match: { channel: 'fake', conversationKind: 'dm' },
            on: 'dispatch',
            agent: 'main',
            requests: { remindAfterMs: [200], expireAfterMs: 1500 },
          },
        ],
      },
      ctx(d),
    );
    expect(ok.policy.requests).toEqual({ remindAfterMs: [500, 1500], expireAfterMs: 3000, questionDefaultAfterMs: 1000 });
    expect(ok.agents.main?.requests).toEqual({ remindAfterMs: [300, 800], expireAfterMs: 2000, questionDefaultAfterMs: 1000 });
    expect(configTable(ok)?.bindings[0]?.requests).toEqual({ remindAfterMs: [200], expireAfterMs: 1500 });

    const bad = (raw: unknown, re: RegExp) => expect(() => resolveConfig({ dataDir: d, cwd: d, ...raw }, ctx(d))).toThrow(re);
    bad({ policy: { requests: { expireAfterMs: 500 } } }, /expireAfterMs|invalid config/);
    bad({ policy: { requests: { expireAfterMs: 8 * 86_400_000 } } }, /expireAfterMs|invalid config/);
    bad({ policy: { requests: { remindAfterMs: [1000, 500], expireAfterMs: 5000 } } }, /strictly ascending/);
    bad({ policy: { requests: { remindAfterMs: [5000], expireAfterMs: 5000 } } }, /strictly less than expireAfterMs/);
    bad({ policy: { requests: { questionDefaultAfterMs: 5000, expireAfterMs: 5000 } } }, /questionDefaultAfterMs/);
    bad(
      {
        agents: { main: { harness: 'claude-code', requests: { remindAfterMs: [2500], expireAfterMs: 2000 } } },
      },
      /strictly less than expireAfterMs/,
    );
    bad(
      {
        agents: { main: { harness: 'claude-code' } },
        bindings: [
          {
            id: 'b1',
            match: {},
            on: 'dispatch',
            agent: 'main',
            requests: { remindAfterMs: [2000], expireAfterMs: 1500 },
          },
        ],
      },
      /strictly less than expireAfterMs/,
    );
  });

  it('enforces binding > agent > deployment policy precedence at runtime #RQ-7', async () => {
    const script: FakeTurnScript = async (t) => {
      const id = `req-${t.turnId}`;
      t.emit({
        t: 'request.opened',
        requestId: id,
        kind: 'tool_approval',
        title: 'Run privileged script',
        risk: { writes: true, elevated: true },
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      });
      await t.waitDecision(id);
    };

    const w = await daemon({
      script,
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }),
      },
      raw: {
        policy: {
          owners: ['fake:alice'],
          requests: { remindAfterMs: [10_000], expireAfterMs: 60_000 },
        },
        agents: {
          main: {
            harness: 'claude-code',
            requests: { remindAfterMs: [8_000], expireAfterMs: 30_000 },
          },
        },
        defaultAgent: 'main',
        bindings: [
          {
            id: 'fast-bind',
            match: { channel: 'fake', conversation: 'c-fast' },
            on: 'dispatch',
            agent: 'main',
            session: { key: 's:fast-bind' },
            requests: { remindAfterMs: [250], expireAfterMs: 1000 },
          },
          {
            id: 'agent-bind',
            match: { channel: 'fake', conversation: 'c-agent' },
            on: 'dispatch',
            agent: 'main',
            session: { key: 's:agent-bind' },
          },
        ],
      },
    });

    // Binding override (1000ms) beats agent (30s) and deployment (60s).
    await w.chat.inject({
      id: 'm-fast',
      conversation: { id: 'c-fast', kind: 'dm' },
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      text: 'go fast',
    });
    const c = await w.client();
    const fastReq = await until(() => w.gw.hub.snapshot('s:fast-bind').pendingRequests[0]);
    const listFast = await c.requestsList({ sessionKey: 's:fast-bind' });
    expect(listFast.requests[0]).toMatchObject({
      requestId: fastReq.requestId,
      riskLevel: 'high',
      waitState: 'open',
      nextAction: 'remind',
      nextReminderIndex: 1,
    });
    // Expires & parks around ~1000ms (well before agent's 30s).
    await until(
      () =>
        w.gw.hub.log
          .read('s:fast-bind', 0)
          .some((e) => e.body.t === 'turn.completed' && (e.body as BodyOf<'turn.completed'>).error?.code === 'request_expired_parked'),
      3500,
    );

    // Agent-level override (30s) beats deployment (60s) when binding sets no requests block.
    await w.chat.inject({
      id: 'm-agent',
      conversation: { id: 'c-agent', kind: 'dm' },
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      text: 'go agent',
    });
    await until(() => w.gw.hub.snapshot('s:agent-bind').pendingRequests.length === 1);
    const listAgent = await c.requestsList({ sessionKey: 's:agent-bind' });
    const reqAgent = listAgent.requests[0]!;
    // Agent-level remindAfterMs[0] = 8_000 overrides deployment's 10_000.
    expect(reqAgent.nextAction).toBe('remind');
    expect(reqAgent.nextActionAt! - reqAgent.waitingSince!).toBeGreaterThanOrEqual(7_500);
    expect(reqAgent.nextActionAt! - reqAgent.waitingSince!).toBeLessThanOrEqual(8_500);
    // Clean up pending turn.
    await c.command({ type: 'resolve', sessionKey: 's:agent-bind', requestId: reqAgent.requestId, decision: { kind: 'deny' } });
    c.close();
  });

  it('end-to-end waiting lifecycle: quiet on_reminder pushes, CLI aio requests [--parked] [--json], aio answer, owner notice, all 5 late-answer gates, and clean resume #RQ-7 #FD-1 #FD-4 #FD-5', async () => {
    let turnNum = 0;
    const decisions: Decision[] = [];
    const script: FakeTurnScript = async (t) => {
      turnNum++;
      if (turnNum === 1) {
        t.emit({
          t: 'request.opened',
          requestId: 'req-park-1',
          kind: 'tool_approval',
          title: 'Deploy database migration',
          risk: { writes: true, elevated: true },
          allowedDecisions: ['allow_once', 'deny'],
          allowAlways: false,
          defaultDeny: true,
        });
        const d = await t.waitDecision('req-park-1');
        decisions.push(d);
        return;
      }
      if (turnNum === 2) {
        t.emit({
          t: 'request.opened',
          requestId: 'ask-park-2',
          kind: 'question',
          title: 'Target region?',
          risk: {},
          questions: [{ id: '0', text: 'Region?', options: [{ label: 'us-east' }, { label: 'eu-west' }] }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        const d = await t.waitDecision('ask-park-2');
        decisions.push(d);
        return;
      }
      t.emit({ t: 'text.snapshot', text: 'resumed cleanly', final: true }, { audience: 'answer' });
    };

    const dmBot = new FakeChannel('dm-bot', NO_BUTTONS_NO_EDIT_CAPS);
    const w = await daemon({
      script,
      moreChannels: [dmBot],
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['fake:alice', 'dm-bot:alice', 'local:me'], routes: [] }),
      },
      raw: {
        policy: {
          owners: ['fake:alice', 'dm-bot:alice'],
          requests: { remindAfterMs: [250, 550], expireAfterMs: 1000 },
        },
        agents: { main: { harness: 'claude-code' } },
        defaultAgent: 'main',
        feed: {
          routes: [
            {
              id: 'owner-quiet',
              when: ['request'],
              push: 'on_reminder',
              to: { channel: 'dm-bot', account: 'default', conversationId: 'dm-owner' },
            },
          ],
        },
      },
    });
    expect(FEATURES).toContain('requests.waiting');

    const c = await w.client();
    const sFlag = ['--socket', w.config.socketPath];

    // Turn 1: approval opens -> quiet at t=0 (0 DM pushes), visible immediately in aio requests.
    await c.command({ type: 'input', sessionKey: 's:wait-e2e', input: { content: [{ type: 'text', text: 'deploy' }] }, mode: 'queue' });
    await until(() => w.gw.hub.snapshot('s:wait-e2e').pendingRequests.length === 1);
    expect(dmBot.sent).toHaveLength(0);

    const openCli = await cli(['requests', '--session', 's:wait-e2e', ...sFlag]);
    expect(openCli.code).toBe(0);
    expect(openCli.out).toContain('s:wait-e2e\treq-park-1\topen\tnext: remind #1');

    // Wait for Rem 1 & Rem 2 on dmBot (1 each).
    await until(() => dmBot.sent.length >= 2, 2000);
    const rem2MsgId = dmBot.sent[1]!.providerMessageId!;

    // Wait for expiry & parking + deduplicated close follow-up + request.expired_parked owner notice.
    await until(
      () =>
        w.gw.hub.log
          .read('s:wait-e2e', 0)
          .some((e) => e.body.t === 'turn.completed' && (e.body as BodyOf<'turn.completed'>).error?.code === 'request_expired_parked'),
      3000,
    );
    await until(() => dmBot.sent.some((m) => m.msg.text.includes('send a message') || m.msg.text.includes('resume')), 2000);

    // Zero denials reached the harness script!
    expect(decisions).toEqual([]);

    // CLI `aio requests --parked` and `--parked --json` show parked request with resumeHint.
    const parkedPlain = await cli(['requests', '--session', 's:wait-e2e', '--parked', ...sFlag]);
    expect(parkedPlain.code).toBe(0);
    expect(parkedPlain.out).toContain('Parked:');
    expect(parkedPlain.out).toContain('req-park-1\texpired_parked');

    const parkedJson = await cli(['requests', '--session', 's:wait-e2e', '--parked', '--json', ...sFlag]);
    expect(parkedJson.code).toBe(0);
    const parsedParked = JSON.parse(parkedJson.out) as { requests: OpenRequest[]; parked?: ParkedRequest[] };
    expect(parsedParked.requests).toEqual([]);
    expect(parsedParked.parked?.find((p) => p.requestId === 'req-park-1')).toMatchObject({
      sessionKey: 's:wait-e2e',
      requestId: 'req-park-1',
      kind: 'tool_approval',
    });
    const resumeHint = parsedParked.parked!.find((p) => p.requestId === 'req-park-1')!.resumeHint;
    expect(resumeHint).toBeTruthy();

    // CLI `aio deliveries` shows reminder stages [rem#1] and [rem#2].
    const delivCli = await cli(['deliveries', '--session', 's:wait-e2e', '--request', 'req-park-1', ...sFlag]);
    expect(delivCli.code).toBe(0);
    expect(delivCli.out).toContain('[rem#1]');
    expect(delivCli.out).toContain('[rem#2]');

    // CLI `aio answer` on expired request exits 65 and returns `{ ok: false, code: 'request_expired', message, resumeHint }`.
    const ansJson = await cli(['answer', 's:wait-e2e', 'req-park-1', '--allow', '--json', ...sFlag]);
    expect(ansJson.code).toBe(65);
    expect(JSON.parse(ansJson.out)).toEqual({
      ok: false,
      code: 'request_expired',
      message: resumeHint,
      resumeHint,
    });

    // Gate 1: client.command({ type: 'resolve' }) fails with request_expired + resumeHint.
    const gate1Err = await c
      .command({ type: 'resolve', sessionKey: 's:wait-e2e', requestId: 'req-park-1', decision: { kind: 'allow_once' } })
      .catch((e: unknown) => e);
    expect(gate1Err).toBeInstanceOf(CommandError);
    expect((gate1Err as CommandError).code).toBe('request_expired');
    expect((gate1Err as CommandError).message).toContain(resumeHint);

    // Gate 2: req: button click via channel returns request_expired + resumeHint.
    const gate2 = await w.chat.inject({
      id: 'clk-req-late',
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      content: [{ type: 'event', name: 'action', data: { actionId: 'req:req-park-1:allow_once', messageId: 'm1' } }],
    });
    expect(gate2).toMatchObject({
      accepted: true,
      actionResult: { ok: false, reason: 'request_expired', message: resumeHint },
    });

    // Gate 5: quoted DM reply to reminder message returns request_expired + resumeHint.
    const dmSentBeforeQuote = dmBot.sent.length;
    const gate5 = await dmBot.inject({
      id: 'dm-quote-late',
      conversation: { id: 'dm-owner', kind: 'dm' },
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      parentMessageId: rem2MsgId,
      text: '1',
    });
    expect(gate5).toMatchObject({
      accepted: true,
      actionResult: { ok: false, reason: 'request_expired', message: resumeHint },
    });
    await until(() => dmBot.sent.length > dmSentBeforeQuote, 2000);
    expect(dmBot.sent.at(-1)!.msg.text).toContain(resumeHint);

    // Turn 2: question request expires & parks -> test Gate 3 (ask: form click) and Gate 4 (chat /answer).
    await c.command({ type: 'input', sessionKey: 's:wait-e2e', input: { content: [{ type: 'text', text: 'ask me' }] }, mode: 'queue' });
    await until(
      () => w.gw.hub.log.read('s:wait-e2e', 0).filter((e) => e.body.t === 'turn.completed').length === 2,
      3000,
    );
    const askCode = questionActionId('s:wait-e2e', 'ask-park-2');
    const gate3 = await w.chat.inject({
      id: 'clk-ask-late',
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      content: [
        {
          type: 'event',
          name: 'action',
          data: { actionId: askCode, messageId: 'm2', formValue: { '0': 'us-east' } },
        },
      ],
    });
    expect(gate3).toMatchObject({
      accepted: true,
      actionResult: { ok: false, reason: 'request_expired' },
    });
    const askHint = (gate3 as { actionResult?: { message?: string } }).actionResult?.message;
    expect(askHint).toBeTruthy();

    // Gate 4: chat /answer <askCode> <text> returns request_expired + resumeHint.
    const chatSentBeforeSlash = w.chat.sent.length;
    await w.chat.inject({
      id: 'slash-answer-late',
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      text: `/answer ${askCode} us-east`,
    });
    await until(() => w.chat.sent.length > chatSentBeforeSlash, 2000);
    expect(w.chat.sent.at(-1)!.msg.text).toContain(askHint!);

    // Turn 3: next user message resumes cleanly on the same session.
    await c.command({ type: 'input', sessionKey: 's:wait-e2e', input: { content: [{ type: 'text', text: 'continue' }] }, mode: 'queue' });
    await until(
      () => w.gw.hub.log.read('s:wait-e2e', 0).filter((e) => e.body.t === 'turn.completed').length === 3,
      2000,
    );
    const lastText = w.gw.hub.log
      .read('s:wait-e2e', 0)
      .filter((e) => e.body.t === 'text.snapshot')
      .at(-1)?.body as BodyOf<'text.snapshot'>;
    expect(lastText.text).toBe('resumed cleanly');
    c.close();
  });

  it('declared question defaults settle at defaultAt, emit request.default_assumed owner notice under when: [request], and record answeredBy default #RQ-6 #RQ-7 #FD-5', async () => {
    const got: Decision[] = [];
    const script: FakeTurnScript = async (t) => {
      t.emit({
        t: 'request.opened',
        requestId: 'q-def-1',
        kind: 'question',
        title: 'Pick deploy target',
        risk: {},
        questions: [{ id: '0', text: 'Target?', options: [{ label: 'staging' }, { label: 'prod' }], defaultAnswer: 'staging' }],
        allowedDecisions: ['answer', 'deny'],
        allowAlways: false,
        defaultDeny: false,
      });
      const d = await t.waitDecision('q-def-1');
      got.push(d);
      t.emit({ t: 'text.snapshot', text: `deployed to ${d.kind === 'answer' ? d.answers['0'] : 'none'}`, final: true }, { audience: 'answer' });
    };

    const dmBot = new FakeChannel('dm-bot', NO_BUTTONS_NO_EDIT_CAPS);
    const w = await daemon({
      script,
      moreChannels: [dmBot],
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['fake:alice', 'dm-bot:alice', 'local:me'], routes: [] }),
      },
      raw: {
        policy: {
          owners: ['fake:alice', 'dm-bot:alice'],
          requests: { remindAfterMs: [300], expireAfterMs: 5000, questionDefaultAfterMs: 1000 },
        },
        agents: { main: { harness: 'claude-code' } },
        defaultAgent: 'main',
        feed: {
          routes: [
            {
              id: 'owner-req',
              when: ['request'],
              push: 'immediate',
              to: { channel: 'dm-bot', account: 'default', conversationId: 'dm-owner' },
            },
          ],
        },
      },
    });

    const c = await w.client();
    await c.command({ type: 'input', sessionKey: 's:def-e2e', input: { content: [{ type: 'text', text: 'ship it' }] }, mode: 'queue' });

    await until(() => w.gw.hub.log.read('s:def-e2e', 0).some((e) => e.body.t === 'turn.completed'), 4000);
    expect(got).toEqual([{ kind: 'answer', answers: { '0': 'staging' } }]);

    // Session log records assumption notice.
    const logEvs = w.gw.hub.log.read('s:def-e2e', 0);
    expect(logEvs.some((e) => e.body.t === 'notice' && (e.body as BodyOf<'notice'>).code === 'request_default_assumed')).toBe(true);

    // Owner DM received both the closed receipt and the request.default_assumed notice under `when: ['request']`.
    await until(() => dmBot.sent.some((m) => m.msg.text.includes('Assumed default') && m.msg.text.includes('staging')), 2000);
    const deliveries = (await c.deliveriesList({ sessionKey: 's:def-e2e', requestId: 'q-def-1' })).deliveries;
    expect(deliveries.length).toBeGreaterThanOrEqual(1);
    expect(deliveries[0]!.answeredBy).toEqual({ kind: 'default', where: 'timeout' });

    // Format helpers render wait state, next action, and delivery actor cleanly.
    expect(formatDeliveryLines({ deliveries }).join('\n')).toContain('by:default');
    c.close();
  });

  it('task run (run:*) request expiry settles run.ended with status timeout and non-resumable late-answer hint #RQ-7 #RN-1', async () => {
    const script: FakeTurnScript = async (t) => {
      t.emit({
        t: 'request.opened',
        requestId: 'run-req-1',
        kind: 'tool_approval',
        title: 'Run db seed',
        risk: { writes: true, elevated: true },
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      });
      await t.waitDecision('run-req-1');
    };

    const w = await daemon({
      script,
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }),
      },
      raw: {
        policy: {
          owners: ['fake:alice'],
          requests: { remindAfterMs: [], expireAfterMs: 1000 },
        },
        agents: {
          worker: { harness: 'claude-code', mode: 'task' },
        },
      },
    });

    const host = await w.host();
    await host.runStart({
      runId: 'job-exp-1',
      agent: 'worker',
      input: [{ type: 'text', text: 'seed database' }],
    });

    const res = await host.runEndedOf('job-exp-1');
    expect(res.status).toBe('timeout');
    expect(res.exitCode).toBe(124);
    expect(res.error?.code).toBe('request_expired_parked');

    // Late answer via CLI returns exit 65 with non-resumable task-run hint.
    const ans = await cli(['answer', 'run:job-exp-1', 'run-req-1', '--allow', '--json', '--socket', w.config.socketPath]);
    expect(ans.code).toBe(65);
    const parsed = JSON.parse(ans.out) as { ok: boolean; code: string; resumeHint: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe('request_expired');
    expect(parsed.resumeHint).toMatch(/new task run|cannot be resumed/i);
    host.close();
  });

  it('formatRequestLines renders waitState, nextAction countdown, riskLevel, and parked section cleanly #RQ-7', () => {
    const now = 1_700_000_000_000;
    const lines = formatRequestLines(
      {
        requests: [
          {
            sessionKey: 's:main',
            requestId: 'r1',
            kind: 'tool_approval',
            title: 'Run bash',
            openedAt: now - 600_000,
            risk: { writes: true, elevated: true },
            allowedDecisions: ['allow_once', 'deny'],
            allowAlways: false,
            defaultDeny: true,
            answerable: true,
            riskLevel: 'high',
            waitState: 'reminded',
            reminderStage: 1,
            nextAction: 'remind',
            nextActionAt: now + 6_480_000,
            nextReminderIndex: 2,
          },
        ],
        parked: [
          {
            sessionKey: 's:old',
            requestId: 'r0',
            kind: 'question',
            title: 'Pick color',
            openedAt: now - 90_000_000,
            expiredAt: now - 3_600_000,
            resumeHint: 'Send a message to resume.',
          },
        ],
      },
      now,
    );
    expect(lines[0]).toBe('s:main\tr1\treminded (#1)\tnext: remind #2 in 1h48m\ttool_approval, risk:high, answerable\tRun bash');
    expect(lines[1]).toBe('Parked:');
    expect(lines[2]).toBe('s:old\tr0\texpired_parked\tPick color\tSend a message to resume.');
  });

  it('initial RequestChangeEvent and FeedDelivery carry full wait/nextAction/default metadata immediately, even with remindAfterMs: [] #RQ-7 #FD-5', async () => {
    const dmBot = new FakeChannel('dm-bot', NO_BUTTONS_NO_EDIT_CAPS);
    const script: FakeTurnScript = async (t) => {
      t.emit({
        t: 'request.opened',
        requestId: 'q-init-meta',
        kind: 'question',
        title: 'Choose deploy target',
        risk: {},
        allowedDecisions: ['answer', 'deny'],
        allowAlways: false,
        defaultDeny: false,
        questions: [
          {
            id: '0',
            text: 'Target?',
            options: [{ label: 'staging' }, { label: 'canary' }],
            defaultAnswer: 'staging',
          },
        ],
      });
      await t.waitDecision('q-init-meta');
    };

    const w = await daemon({
      script,
      moreChannels: [dmBot],
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['fake:alice', 'dm-bot:alice', 'local:me'], routes: [] }),
      },
      raw: {
        policy: {
          owners: ['fake:alice', 'dm-bot:alice'],
          requests: { remindAfterMs: [], expireAfterMs: 10_000, questionDefaultAfterMs: 3000 },
        },
        agents: { main: { harness: 'claude-code' } },
        defaultAgent: 'main',
        feed: {
          routes: [
            {
              id: 'owner-req',
              when: ['request'],
              push: 'immediate',
              to: { channel: 'dm-bot', account: 'default', conversationId: 'dm-owner' },
            },
          ],
        },
      },
    });

    const reqEvents: RequestChangeEvent[] = [];
    const deliveryEvents: FeedDelivery[] = [];
    const unsubReq = w.gw.onRequestChange(
      { kind: 'human', principal: { id: 'local:me', labels: ['owner'] }, evidence: 'local' },
      (ev) => reqEvents.push(ev),
    );
    const unsubDel = w.gw.onDeliveryChange(
      { kind: 'human', principal: { id: 'local:me', labels: ['owner'] }, evidence: 'local' },
      (rec) => deliveryEvents.push(rec),
    );
    try {
      const c = await w.client();
      await c.command({ type: 'input', sessionKey: 's:init-meta', input: { content: [{ type: 'text', text: 'deploy' }] }, mode: 'queue' });
      await until(() => reqEvents.some((e) => e.type === 'opened') && deliveryEvents.some((d) => d.requestId === 'q-init-meta'), 4000);

      const firstOpened = reqEvents.find((e) => e.type === 'opened');
      expect(firstOpened?.type).toBe('opened');
      if (firstOpened?.type === 'opened') {
        expect(firstOpened.updated).toBeUndefined();
        expect(firstOpened.request.waitState).toBe('open');
        expect(firstOpened.request.nextAction).toBe('default_assume');
        expect(firstOpened.request.nextActionAt).toBeTypeOf('number');
        expect(firstOpened.request.defaultAt).toBeTypeOf('number');
        expect(firstOpened.request.declaredDefaults).toEqual({ '0': 'staging' });
        expect(firstOpened.request.waitingSince).toBeTypeOf('number');
      }

      const firstDelivery = deliveryEvents.find((d) => d.requestId === 'q-init-meta');
      expect(firstDelivery).toBeDefined();
      expect(firstDelivery?.waitState).toBe('open');
      expect(firstDelivery?.nextAction).toBe('default_assume');
      expect(firstDelivery?.nextActionAt).toBeTypeOf('number');

      // Settle cleanly before teardown.
      await c.command({
        type: 'resolve',
        sessionKey: 's:init-meta',
        requestId: 'q-init-meta',
        decision: { kind: 'answer', answers: { '0': 'canary' } },
      });
      c.close();
    } finally {
      unsubReq();
      unsubDel();
    }
  });

  it('aio answer --choose / --text respects reused-requestId isolation when Turn 1 expired and Turn 2 was answered #RQ-1 #RQ-7', async () => {
    let turnNum = 0;
    const script: FakeTurnScript = async (t) => {
      turnNum++;
      t.emit({
        t: 'request.opened',
        requestId: '1',
        kind: 'question',
        title: `Turn ${turnNum} question`,
        risk: {},
        allowedDecisions: ['answer', 'deny'],
        allowAlways: false,
        defaultDeny: false,
        questions: [
          {
            id: '0',
            text: `Pick for turn ${turnNum}`,
            options: [{ label: 'alpha' }, { label: 'beta' }],
          },
        ],
      });
      await t.waitDecision('1');
    };

    const w = await daemon({
      script,
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['fake:alice', 'local:me'], routes: [] }),
      },
      raw: {
        policy: {
          owners: ['fake:alice'],
          requests: { remindAfterMs: [], expireAfterMs: 1000 },
        },
        agents: { main: { harness: 'claude-code' } },
        defaultAgent: 'main',
      },
    });

    const c = await w.client();
    // Turn 1: open requestId="1" and let it expire & park.
    await c.command({ type: 'input', sessionKey: 's:cli-reuse', input: { content: [{ type: 'text', text: 'turn 1' }] }, mode: 'queue' });
    await until(() => w.gw.hub.log.read('s:cli-reuse', 0).some((e) => e.body.t === 'turn.completed'), 4000);

    // While Turn 1 is the latest resolution for "1", aio answer --choose returns exit 65 with request_expired.
    const expRes = await cli(['answer', 's:cli-reuse', '1', '--choose', '1', '--json', '--socket', w.config.socketPath]);
    expect(expRes.code).toBe(65);
    expect(JSON.parse(expRes.out)).toMatchObject({ ok: false, code: 'request_expired' });

    // Turn 2: reuse requestId="1" and answer it normally.
    await c.command({ type: 'input', sessionKey: 's:cli-reuse', input: { content: [{ type: 'text', text: 'turn 2' }] }, mode: 'queue' });
    await until(() => w.gw.hub.log.read('s:cli-reuse', 0).filter((e) => e.body.t === 'request.opened').length === 2, 4000);
    const originalTurn = w.gw.hub.log.read('s:cli-reuse', 0).find((e) => e.body.t === 'request.opened')!.turnId!;
    const stale = await cli(['answer', 's:cli-reuse', '1', '--turn', originalTurn, '--text', 'alpha', '--json', '--socket', w.config.socketPath]);
    expect(stale.code).not.toBe(0);
    const current = (await c.requestsList({ sessionKey: 's:cli-reuse' })).requests[0]!;
    expect(current.turnId).not.toBe(originalTurn);
    expect(formatRequestLines({ requests: [current] })[0]).toContain(`turn:${current.turnId}`);
    const answer = await cli(['answer', 's:cli-reuse', '1', '--choose', '2', '--note', 'Selected sample B', '--socket', w.config.socketPath]);
    expect(answer.code).toBe(0);
    await until(() => w.gw.hub.log.read('s:cli-reuse', 0).filter((e) => e.body.t === 'turn.completed').length === 2, 4000);
    expect(w.gw.requestWait.get('s:cli-reuse', current.turnId!, '1')?.history.at(-1)).toMatchObject({
      kind: 'answered', reason: 'answer', note: 'Selected sample B',
    });

    // Now Turn 2's answered resolution is the latest for "1": aio answer --choose and --text must exit 1 (NOT Turn 1's exit 65 request_expired!).
    const chooseAfter = await cli(['answer', 's:cli-reuse', '1', '--choose', '1', '--socket', w.config.socketPath]);
    expect(chooseAfter.code).toBe(1);
    expect(chooseAfter.err).toContain('no open request 1');
    expect(chooseAfter.err).not.toContain('expired');

    const textAfter = await cli(['answer', 's:cli-reuse', '1', '--text', 'alpha', '--socket', w.config.socketPath]);
    expect(textAfter.code).toBe(1);
    expect(textAfter.err).toContain('no open request 1');
    expect(textAfter.err).not.toContain('expired');

    c.close();
  });

  it('withdrawLeftoverRequestsFromLog reconciles request_wait_state to withdrawn and unblocks lookupExpired & prune #RQ-7 #RS-7', async () => {
    const w = await daemon({
      raw: {
        policy: {
          owners: ['fake:alice'],
          requests: { remindAfterMs: [60_000], expireAfterMs: 120_000 },
        },
        agents: { main: { harness: 'claude-code' } },
        defaultAgent: 'main',
      },
    });
    const t0 = Date.now() - 5_000;
    const reqBody: BodyOf<'request.opened'> = {
      t: 'request.opened',
      requestId: 'shared-id',
      kind: 'tool_approval',
      title: 'Leftover request',
      risk: { writes: true, elevated: true },
      allowedDecisions: ['allow_once', 'deny'],
      allowAlways: false,
      defaultDeny: true,
      resolver: { kind: 'human', principals: ['fake:alice'], routes: [] },
    };
    w.gw.hub.append('s:ended-session', {
      ts: t0,
      turnId: 't_ended',
      level: 'primary',
      audience: 'approval',
      durability: 'durable',
      body: reqBody,
    });
    // Seed an open wait-state row as it would exist before crash/withdrawal.
    w.gw.requestWait.upsertOpen({
      sessionKey: 's:ended-session',
      turnKey: 't_ended',
      requestId: 'shared-id',
      state: 'open',
      openedAt: t0,
      waitingSince: t0,
      riskLevel: 'high',
      nextAction: 'remind',
      nextActionAt: t0 + 60_000,
      expiresAt: t0 + 120_000,
      kind: 'tool_approval',
      title: 'Leftover request',
    });
    // Another session has an expired row with the same requestId.
    w.gw.requestWait.markExpiredParked({
      sessionKey: 's:other-session',
      turnKey: 't_other',
      requestId: 'shared-id',
      resumeHint: 'Resume s:other-session',
      settledAt: t0 + 1000,
      settledReason: 'expired_parked',
      openedAt: t0,
      waitingSince: t0,
      riskLevel: 'high',
      kind: 'tool_approval',
      title: 'Other request',
    });
    // Before withdrawal, active row blocks cross-session lookupExpired.
    expect(w.gw.requestWait.lookupExpired({ requestId: 'shared-id' })).toBeUndefined();

    // Withdraw via withdrawLeftoverRequestsFromLog (as adoptRunningTurns does for ended sessions / removed agents).
    const ids = withdrawLeftoverRequestsFromLog(w.gw.hub, 's:ended-session', 'session_ended');
    expect(ids).toEqual(['shared-id']);

    const rec = w.gw.requestWait.get('s:ended-session', 't_ended', 'shared-id');
    expect(rec?.state).toBe('withdrawn');
    expect(rec?.nextAction).toBeUndefined();
    expect(rec?.nextActionAt).toBeUndefined();
    expect(rec?.settledReason).toBe('session_ended');
    // Cross-session lookupExpired is no longer falsely blocked!
    expect(w.gw.requestWait.lookupExpired({ requestId: 'shared-id' })?.sessionKey).toBe('s:other-session');
    // Terminal withdrawn row is now eligible for prune().
    expect(w.gw.requestWait.prune(Date.now() + 1000)).toBeGreaterThanOrEqual(1);
    expect(w.gw.requestWait.get('s:ended-session', 't_ended', 'shared-id')).toBeUndefined();
  });

  it('aio requests --parked exits 69 on an older daemon with requests.list but without requests.waiting #RQ-7', async () => {
    const dir = tmp();
    const sock = join(dir, 'old-waiting.sock');
    const srv = createServer((socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString();
        let idx: number;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          const f = JSON.parse(line) as { id: string; type: string; includeParked?: boolean };
          if (f.type === 'client.features') {
            // Older daemon supports requests.list, NOT requests.waiting.
            socket.write(JSON.stringify({ v: 1, type: 'result', id: f.id, ok: true, value: { features: ['sessions', 'requests.list'] } }) + '\n');
          } else {
            socket.write(JSON.stringify({ v: 1, type: 'result', id: f.id, ok: false, error: { code: 'invalid_frame', message: 'additional property includeParked' } }) + '\n');
          }
        }
      });
    });
    await new Promise<void>((r) => srv.listen(sock, r));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));

    const res = await cli(['requests', '--parked', '--socket', sock]);
    expect(res.code).toBe(69);
    expect(res.err).toContain('no requests.waiting');
  });

  it('headless guard rejects on_reminder rule when agent lowers expireAfterMs below inherited remindAfterMs or req.expiresAt precedes reminders #RQ-7 #FD-5', async () => {
    const dmBot = new FakeChannel('dm-bot', NO_BUTTONS_NO_EDIT_CAPS);
    const w = await daemon({
      moreChannels: [dmBot],
      raw: {
        policy: {
          owners: ['fake:alice', 'dm-bot:alice'],
          // Deployment inherits remindAfterMs: [300_000], expireAfterMs: 600_000
          requests: { remindAfterMs: [300_000], expireAfterMs: 600_000 },
        },
        agents: {
          // Agent lowers expireAfterMs to 5000ms (below inherited 300_000ms reminder -> 0 reminders fire!)
          fast: { harness: 'claude-code', requests: { expireAfterMs: 5000 } },
          // Control agent keeps inherited 300_000ms reminder < 600_000ms expireAfterMs
          slow: { harness: 'claude-code' },
        },
        defaultAgent: 'fast',
        feed: {
          routes: [
            {
              id: 'quiet-only',
              when: ['request'],
              push: 'on_reminder',
              to: { channel: 'dm-bot', account: 'default', conversationId: 'dm-owner' },
            },
          ],
        },
      },
    });

    const c = await w.client();
    const fastSk = (await c.createSession({ agent: 'fast' })).sessionKey;
    const slowSk = (await c.createSession({ agent: 'slow' })).sessionKey;
    const mkHeadlessCtx = (sessionKey: string) => ({
      sessionKey,
      turnId: 't-headless',
      run: { harness: 'claude-code', model: 'default', profile: 'bypass' as const },
      inputs: [
        {
          inputId: 'in-headless',
          origin: { kind: 'human' as const, principal: { id: 'dm-bot:alice', labels: ['owner'] }, evidence: 'platform_signed' as const },
          content: [{ type: 'text' as const, text: 'run headless' }],
          replyRoute: null,
          channelContext: { conversationKind: 'dm' as const },
          receivedAt: Date.now(),
        },
      ],
      replyRoute: null,
      deliveries: [],
    });
    const baseReq: BodyOf<'request.opened'> = {
      t: 'request.opened',
      requestId: 'headless-short-exp',
      kind: 'question',
      title: 'Headless question',
      risk: {},
      allowedDecisions: ['answer', 'deny'],
      allowAlways: false,
      defaultDeny: false,
      questions: [{ id: '0', text: 'Continue?', options: [{ label: 'Yes' }, { label: 'No' }] }],
    };

    // 1. Agent `fast` lowered expireAfterMs (5000) below inherited remindAfterMs (300_000): must NOT upgrade.
    const fastRes = await w.gw.policy.resolve(baseReq, mkHeadlessCtx(fastSk));
    expect(fastRes.kind).toBe('auto');
    if (fastRes.kind === 'auto') expect(fastRes.decision.kind).toBe('deny');

    // 2. Agent `slow` with a short harness `req.expiresAt` (2000ms from now < 300_000ms): must NOT upgrade.
    const shortReqRes = await w.gw.policy.resolve({ ...baseReq, expiresAt: Date.now() + 2000 }, mkHeadlessCtx(slowSk));
    expect(shortReqRes.kind).toBe('auto');
    if (shortReqRes.kind === 'auto') expect(shortReqRes.decision.kind).toBe('deny');

    // 3. Control: agent `slow` without short `expiresAt` DOES have a reminder before expiry -> upgrades to human.
    const slowRes = await w.gw.policy.resolve(baseReq, mkHeadlessCtx(slowSk));
    expect(slowRes.kind).toBe('human');
    c.close();
  });
});
