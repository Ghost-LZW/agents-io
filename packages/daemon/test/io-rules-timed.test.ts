import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { BodyOf, ChannelCaps, FeedDelivery } from '@agents-io/protocol';
import { FakeChannel, defaultChannelCaps, type FakeTurnScript } from '@agents-io/testkit';
import { coreRegistries, EMBEDDED_HARNESS, RequestWaitStore } from '@agents-io/kernel';
import { MIN_READER_VERSION } from '@agents-io/session';
import { daemon, until } from './helpers.js';

const CARD_CAPS: ChannelCaps = {
  ...defaultChannelCaps,
  edit: true,
  buttons: true,
  approvals: 'buttons',
  defaultTier: 'card',
};

const DM_TEXT_CAPS: ChannelCaps = {
  ...defaultChannelCaps,
  edit: false,
  buttons: false,
  approvals: 'none',
  defaultTier: 'final',
};

const asyncUntil = async <T>(fn: () => Promise<T | undefined | false>, ms = 5000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe('IO Rules Part B: Timed-step scheduler, overdue catch-up, notices, screen cards, headless guard, and FD-5 close', () => {
  it('runs the owner worked example (0s inbox -> 0.7s chat-channel initial -> 1.6s reminder -> 2.8s expire & park + FD-5 close) #IR-2 #RQ-6 #RQ-7 #FD-5', async () => {
    const chatChannel = new FakeChannel('chat-channel', CARD_CAPS);
    const harnessDecisions: Array<{ id: string; decision: unknown }> = [];
    const script: FakeTurnScript = async (t) => {
      t.emit({
        t: 'request.opened',
        requestId: 'req-worked',
        kind: 'tool_approval',
        title: 'Run privileged deployment',
        risk: { writes: true, elevated: true },
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      });
      await new Promise<void>((resolve) => {
        t.signal.addEventListener('abort', () => resolve(), { once: true });
        void t.waitDecision('req-worked').then(
          (d) => {
            harnessDecisions.push({ id: 'req-worked', decision: d });
            resolve();
          },
          () => resolve(),
        );
      });
    };

    const w = await daemon({
      script,
      harnessRegistry: coreRegistries().harnessRegistry,
      moreChannels: [chatChannel],
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['chat-channel:alice', 'local:me'], routes: [] }),
      },
      raw: {
        policy: { owners: ['chat-channel:alice', 'local:me'] },
        agents: { 'worker-agent': { harness: EMBEDDED_HARNESS } },
        defaultAgent: 'worker-agent',
        rules: [
          {
            id: 'owner-requests',
            label: 'chat-channel',
            on: ['request'],
            steps: [
              { after: '0s', target: { kind: 'inbox' }, standing: 'answer' },
              {
                after: '700ms',
                target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-owner' },
                standing: 'answer',
              },
              {
                after: '1600ms',
                target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-owner' },
                standing: 'answer',
              },
              { after: '2800ms', target: { kind: 'expire' } },
            ],
          },
        ],
      },
    });

    const c = await w.client();
    await c.command({
      type: 'input',
      sessionKey: 's:worked',
      input: { content: [{ type: 'text', text: 'deploy' }] },
      mode: 'queue',
    });

    // t = 0s: request is in owner inbox (`open`), chat-channel stays quiet!
    await until(() => w.gw.hub.snapshot('s:worked').pendingRequests.length === 1, 3000);
    const list0 = await c.requestsList({ sessionKey: 's:worked' });
    expect(list0.requests).toHaveLength(1);
    expect(list0.requests[0]).toMatchObject({
      requestId: 'req-worked',
      waitState: 'open',
      nextAction: 'remind',
    });
    expect(chatChannel.sent).toHaveLength(0);

    // t ~ 0.7s: Step 1 fires once as clean `stage: 'initial'` (no "Reminder" prefix)
    await until(() => chatChannel.sent.length >= 1, 5000);
    expect(chatChannel.sent[0]!.msg.text).not.toContain('Reminder');
    expect(chatChannel.sent[0]!.msg.text).toContain('Run privileged deployment');
    const del1 = (await c.deliveriesList({ requestId: 'req-worked' })).deliveries;
    expect(del1).toHaveLength(1);
    expect(del1[0]).toMatchObject({
      ruleId: 'owner-requests',
      stage: 'initial',
      status: 'sent',
    });
    expect(del1[0]!.reminderIndex).toBeUndefined();
    expect(del1[0]!.itemKey).toMatch(/:step:owner-requests:1$/);

    // t ~ 1.6s: Step 2 fires once as `stage: 'reminder'`, `reminderIndex: 1`
    await until(() => chatChannel.sent.length >= 2, 5000);
    expect(chatChannel.sent[1]!.msg.text).toContain('Reminder');
    const del2 = (await c.deliveriesList({ requestId: 'req-worked' })).deliveries;
    const remRow = del2.find((d) => d.itemKey.endsWith(':step:owner-requests:2'));
    expect(remRow).toMatchObject({
      ruleId: 'owner-requests',
      stage: 'reminder',
      reminderIndex: 1,
      status: 'sent',
    });

    // t ~ 2.8s: Step 3 expires & parks (NEVER sends deny), closes both cards (`FD-5`), posts 1 parked notice
    await until(() => w.gw.hub.snapshot('s:worked').pendingRequests.length === 0, 6000);
    await asyncUntil(async () => {
      const ds = (await c.deliveriesList({ requestId: 'req-worked' })).deliveries;
      return ds.length === 2 && ds.every((d) => d.status === 'closed');
    }, 4000);
    await until(() => chatChannel.sent[0]!.edits.length === 1 && chatChannel.sent[1]!.edits.length === 1, 3000);
    // Parked notice delivered once on chat-channel
    await until(() => chatChannel.sent.some((m) => m.msg.text.includes('Send a message in this conversation to resume')), 3000);

    // Harness NEVER received a fake `deny` decision (`RQ-2`, `RQ-7`)
    expect(harnessDecisions).toHaveLength(0);
    const parked = (await c.requestsList({ sessionKey: 's:worked', includeParked: true })).parked ?? [];
    expect(parked.some((p) => p.requestId === 'req-worked')).toBe(true);
    // Exactly 2 request sends + 1 parked notice = 3 sends total (zero duplicates)
    expect(chatChannel.sent).toHaveLength(3);
    c.close();
  });

  it('cancels pending channel steps cleanly when the owner answers before step delay #IR-2 #RQ-7 #FD-5', async () => {
    const chatChannel = new FakeChannel('chat-channel', CARD_CAPS);
    const script: FakeTurnScript = async (t) => {
      t.emit({
        t: 'request.opened',
        requestId: 'req-cancel',
        kind: 'tool_approval',
        title: 'Run quick migration',
        risk: { writes: true },
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      });
      await t.waitDecision('req-cancel');
    };

    const w = await daemon({
      script,
      harnessRegistry: coreRegistries().harnessRegistry,
      moreChannels: [chatChannel],
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['chat-channel:alice', 'local:me'], routes: [] }),
      },
      raw: {
        policy: { owners: ['chat-channel:alice', 'local:me'] },
        agents: { 'worker-agent': { harness: EMBEDDED_HARNESS } },
        defaultAgent: 'worker-agent',
        rules: [
          {
            id: 'quiet-then-chat',
            on: ['request'],
            steps: [
              { after: '0s', target: { kind: 'inbox' }, standing: 'answer' },
              {
                after: '1000ms',
                target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-owner' },
                standing: 'answer',
              },
              {
                after: '2000ms',
                target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-owner' },
                standing: 'answer',
              },
              { after: '5000ms', target: { kind: 'expire' } },
            ],
          },
        ],
      },
    });

    const c = await w.client();
    await c.command({
      type: 'input',
      sessionKey: 's:cancel',
      input: { content: [{ type: 'text', text: 'migrate' }] },
      mode: 'queue',
    });
    await until(() => w.gw.hub.snapshot('s:cancel').pendingRequests.length === 1, 3000);
    const openedAt = Date.now();

    // Answer promptly, well before the 1000ms channel step
    await c.command({
      type: 'resolve',
      sessionKey: 's:cancel',
      requestId: 'req-cancel',
      decision: { kind: 'allow_once' },
    });
    await until(() => w.gw.hub.snapshot('s:cancel').pendingRequests.length === 0, 2000);

    // Wait past the 1000ms step window and assert 0 channel sends!
    await new Promise((r) => setTimeout(r, Math.max(250, openedAt + 1250 - Date.now())));
    expect(chatChannel.sent).toHaveLength(0);
    const deliveries = (await c.deliveriesList({ requestId: 'req-cancel' })).deliveries;
    expect(deliveries).toHaveLength(0);
    const waitRec = w.gw.requestWait.getActive('s:cancel', 'req-cancel');
    expect(waitRec).toBeUndefined();
    c.close();
  });

  it('catches up multi-destination overdue steps with exactly 1 latest push per destination and enforces expire > default > steps precedence #IR-2 #RQ-7 #FD-5', async () => {
    const chatChannel = new FakeChannel('chat-channel', CARD_CAPS);
    const botChannel = new FakeChannel('bot-channel', CARD_CAPS);

    const script: FakeTurnScript = async (t) => {
      t.emit({
        t: 'request.opened',
        requestId: 'req-overdue',
        kind: 'tool_approval',
        title: 'Multi-destination approval',
        risk: { writes: true, elevated: true },
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      });
      await t.waitDecision('req-overdue');
    };

    const w = await daemon({
      script,
      harnessRegistry: coreRegistries().harnessRegistry,
      moreChannels: [chatChannel, botChannel],
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['chat-channel:alice', 'bot-channel:alice', 'local:me'], routes: [] }),
      },
      raw: {
        policy: { owners: ['chat-channel:alice', 'bot-channel:alice', 'local:me'] },
        agents: { 'worker-agent': { harness: EMBEDDED_HARNESS } },
        defaultAgent: 'worker-agent',
        rules: [
          {
            id: 'chat-escalation',
            on: ['request'],
            steps: [
              { after: '0s', target: { kind: 'inbox' }, standing: 'answer' },
              { after: '30s', target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'c-chat' }, standing: 'answer' },
              { after: '2h', target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'c-chat' }, standing: 'answer' },
              { after: '24h', target: { kind: 'expire' } },
            ],
          },
          {
            id: 'bot-escalation',
            on: ['request'],
            steps: [
              { after: '5m', target: { kind: 'channel', channel: 'bot-channel', account: 'default', conversationId: 'c-bot' }, standing: 'answer' },
              { after: '10m', target: { kind: 'channel', channel: 'bot-channel', account: 'default', conversationId: 'c-bot' }, standing: 'answer' },
            ],
          },
        ],
      },
    });

    const c = await w.client();
    await c.command({
      type: 'input',
      sessionKey: 's:overdue',
      input: { content: [{ type: 'text', text: 'check' }] },
      mode: 'queue',
    });
    await until(() => w.gw.hub.snapshot('s:overdue').pendingRequests.length === 1, 3000);
    const snap = w.gw.hub.snapshot('s:overdue');
    const req = snap.pendingRequests[0]!;
    const turnId = snap.turn!.turnId;
    const now = Date.now();
    const threeHoursAgo = now - 3 * 3_600_000;

    // Simulate 3h downtime: chat-channel@30s, chat-channel@2h, bot-channel@5m, bot-channel@10m are ALL overdue!
    const query = {
      sessionKey: 's:overdue',
      turnId,
      turnKey: turnId,
      requestId: req.requestId,
      request: req,
      resolver: req.resolver!,
      ctx: {
        sessionKey: 's:overdue',
        turnId,
        run: { harness: 'fake', model: 'm', profile: 'default' as const },
        inputs: [],
        replyRoute: null,
        deliveries: [],
      },
      openedAt: threeHoursAgo,
      waitingSince: threeHoursAgo,
      now,
      riskLevel: 'high' as const,
      reminderStage: 0,
    };

    // 1. nextMilestone returns deliver_steps (not yet at 24h expire)
    const m1 = w.gw.ioRuleEngine.nextMilestone(query);
    expect(m1?.action).toBe('deliver_steps');

    // 2. fireSteps delivers EXACTLY 1 latest push per destination (2h for chat-channel, 10m for bot-channel)
    const fired = await w.gw.ioRuleEngine.fireSteps(query);
    expect(fired.delivered).toBe(true);
    await until(() => chatChannel.sent.length === 1 && botChannel.sent.length === 1, 3000);
    expect(chatChannel.sent).toHaveLength(1);
    expect(botChannel.sent).toHaveLength(1);

    const ds = (await c.deliveriesList({ requestId: 'req-overdue' })).deliveries;
    expect(ds).toHaveLength(2);
    expect(ds.find((d) => d.channel === 'chat-channel')?.itemKey).toMatch(/:step:chat-escalation:2$/);
    expect(ds.find((d) => d.channel === 'bot-channel')?.itemKey).toMatch(/:step:bot-escalation:1$/);
    // Both earlier overdue steps AND both delivered steps are recorded in executed_steps_json
    const executed = w.gw.requestWait.getExecutedSteps('s:overdue', turnId, 'req-overdue');
    expect(executed).toHaveLength(4);

    // 3. Re-querying nextMilestone now points directly to 24h expire_park (zero bursts!)
    const m2 = w.gw.ioRuleEngine.nextMilestone(query);
    expect(m2?.action).toBe('expire_park');

    // 4. Overdue precedence check: past 24h -> expire_park immediately (0 channel pushes even if steps unexecuted)
    const pastExpire = w.gw.ioRuleEngine.nextMilestone({
      ...query,
      requestId: 'req-unseen-expire',
      now: threeHoursAgo + 25 * 3_600_000,
    });
    expect(pastExpire?.action).toBe('expire_park');

    // 5. Overdue precedence check: past 10m defaultAt (and < 24h) on eligible question -> default_assume (0 channel pushes)
    const qReq: BodyOf<'request.opened'> = {
      t: 'request.opened',
      requestId: 'req-unseen-default',
      kind: 'question',
      title: 'Pick env',
      risk: {},
      allowedDecisions: ['answer', 'deny'],
      allowAlways: false,
      defaultDeny: false,
      questions: [{ id: '0', text: 'Env?', options: [{ label: 'dev' }, { label: 'prod' }], defaultAnswer: 'dev' }],
      resolver: req.resolver!,
    };
    const pastDefault = w.gw.ioRuleEngine.nextMilestone({
      ...query,
      requestId: 'req-unseen-default',
      request: qReq,
      riskLevel: 'low',
      declaredDefaults: { '0': 'dev' },
      now: threeHoursAgo + 15 * 60_000,
    });
    expect(pastDefault?.action).toBe('default_assume');

    await c.command({ type: 'resolve', sessionKey: 's:overdue', requestId: 'req-overdue', decision: { kind: 'deny' } });
    c.close();
  });

  it('routes finished notices with when.minDurationMs for channel-only vs inbox+channel rules while keeping short turns silent #FD-1 #FD-3', async () => {
    // Part 1: Channel-only `finished` rule (no inbox step, waits.turnNoticeAfterMs: 0)
    const chOnly = new FakeChannel('chat-channel', CARD_CAPS);
    const script: FakeTurnScript = async (t) => {
      const txt = t.inputs[0]?.content[0]?.type === 'text' ? t.inputs[0].content[0].text : '';
      if (txt === 'long-turn') {
        await new Promise((r) => setTimeout(r, 700));
      }
      t.emit({ t: 'text.snapshot', text: `done: ${txt}`, final: true }, { audience: 'answer' });
    };

    const w1 = await daemon({
      script,
      harnessRegistry: coreRegistries().harnessRegistry,
      moreChannels: [chOnly],
      raw: {
        policy: { owners: ['chat-channel:alice', 'local:me'] },
        agents: { 'worker-agent': { harness: EMBEDDED_HARNESS } },
        defaultAgent: 'worker-agent',
        rules: [
          {
            id: 'finished-channel-only',
            on: ['finished'],
            when: { minDurationMs: 600 },
            steps: [
              {
                after: '0s',
                target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-owner' },
                standing: 'observe',
              },
            ],
          },
        ],
      },
    });
    const c1 = await w1.client();

    // Short turn (< 250ms): silent on channel AND no WaitNotice in inbox
    await c1.command({ type: 'input', sessionKey: 's:fin-ch', input: { content: [{ type: 'text', text: 'short-turn' }] }, mode: 'queue' });
    await until(() => w1.gw.hub.snapshot('s:fin-ch').turn === null && w1.gw.hub.log.read('s:fin-ch', 0).some((e) => e.body.t === 'turn.completed'), 3000);
    await new Promise((r) => setTimeout(r, 120));
    expect(chOnly.sent).toHaveLength(0);
    expect((await c1.noticesRead()).notices).toHaveLength(0);

    // Long turn (>= 250ms): delivered to chat-channel, STILL zero unsolicited WaitNotice in inbox!
    await c1.command({ type: 'input', sessionKey: 's:fin-ch', input: { content: [{ type: 'text', text: 'long-turn' }] }, mode: 'queue' });
    await until(() => chOnly.sent.length === 1, 3000);
    expect(chOnly.sent[0]!.msg.text).toContain('done: long-turn');
    expect((await c1.noticesRead()).notices).toHaveLength(0);
    c1.close();

    // Part 2: Inbox + channel `finished` rule (waits.turnNoticeAfterMs: 0)
    const chBoth = new FakeChannel('chat-channel', CARD_CAPS);
    const w2 = await daemon({
      script,
      harnessRegistry: coreRegistries().harnessRegistry,
      moreChannels: [chBoth],
      raw: {
        policy: { owners: ['chat-channel:alice', 'local:me'] },
        agents: { 'worker-agent': { harness: EMBEDDED_HARNESS } },
        defaultAgent: 'worker-agent',
        rules: [
          {
            id: 'finished-inbox-and-channel',
            on: ['finished'],
            when: { minDurationMs: 600 },
            steps: [
              { after: '0s', target: { kind: 'inbox' }, standing: 'observe' },
              {
                after: '0s',
                target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-owner' },
                standing: 'observe',
              },
            ],
          },
        ],
      },
    });
    const c2 = await w2.client();

    // Short turn (< 250ms): silent on both
    await c2.command({ type: 'input', sessionKey: 's:fin-both', input: { content: [{ type: 'text', text: 'short-turn' }] }, mode: 'queue' });
    await until(() => w2.gw.hub.snapshot('s:fin-both').turn === null && w2.gw.hub.log.read('s:fin-both', 0).some((e) => e.body.t === 'turn.completed'), 3000);
    await new Promise((r) => setTimeout(r, 120));
    expect(chBoth.sent).toHaveLength(0);
    expect((await c2.noticesRead()).notices).toHaveLength(0);

    // Long turn (>= 250ms): BOTH owner inbox WaitNotice AND chat-channel receive it!
    await c2.command({ type: 'input', sessionKey: 's:fin-both', input: { content: [{ type: 'text', text: 'long-turn' }] }, mode: 'queue' });
    await until(() => chBoth.sent.length === 1, 3000);
    expect(chBoth.sent[0]!.msg.text).toContain('done: long-turn');
    const notices = (await c2.noticesRead()).notices;
    expect(notices.some((n) => n.block.event === 'notice' && n.block.code === 'turn.completed' && n.block.text?.includes('done: long-turn'))).toBe(true);
    c2.close();
  });

  it('observed screen card runs timed channel notice and never expires or parks #RQ-2 #RQ-7', async () => {
    const chatChannel = new FakeChannel('chat-channel', CARD_CAPS);
    const script: FakeTurnScript = async (t) => {
      t.emit({
        t: 'session.bound',
        nativeId: 'nat-obs-timed',
        observe: { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript' },
      });
      t.emit({
        t: 'request.opened',
        requestId: 'obs-req-1',
        kind: 'file_change',
        title: 'Edit file in terminal',
        risk: { writes: true },
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: false,
      });
      await t.waitDecision('obs-req-1');
    };

    const w = await daemon({
      script,
      harnessRegistry: coreRegistries().harnessRegistry,
      moreChannels: [chatChannel],
      raw: {
        policy: { owners: ['chat-channel:alice', 'local:me'] },
        agents: { 'worker-agent': { harness: EMBEDDED_HARNESS } },
        defaultAgent: 'worker-agent',
        rules: [
          {
            id: 'obs-rule',
            on: ['request'],
            steps: [
              { after: '0s', target: { kind: 'inbox' }, standing: 'answer' },
              {
                after: '250ms',
                target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-owner' },
                standing: 'answer',
              },
              { after: '1000ms', target: { kind: 'expire' } },
            ],
          },
        ],
      },
    });

    const c = await w.client();
    await c.command({ type: 'input', sessionKey: 's:obs-screen', input: { content: [{ type: 'text', text: 'open' }] }, mode: 'queue' });
    await until(() => chatChannel.sent.length === 1, 3000);
    expect(chatChannel.sent[0]!.msg.text).toContain('Edit file in terminal');
    expect(chatChannel.sent[0]!.msg.text).not.toContain('Turn will park');

    // Wait past the 1000ms expire step — observed screen card MUST remain open and NEVER park!
    await new Promise((r) => setTimeout(r, 950));
    expect(w.gw.hub.snapshot('s:obs-screen').pendingRequests).toHaveLength(1);
    const parked = (await c.requestsList({ sessionKey: 's:obs-screen', includeParked: true })).parked ?? [];
    expect(parked).toHaveLength(0);

    await c.command({ type: 'resolve', sessionKey: 's:obs-screen', requestId: 'obs-req-1', decision: { kind: 'allow_once' } });
    c.close();
  });

  it('preserves empty-config headless auto-deny (default rule never triggers upgrade) while native channel/inbox rules do #IR-1 #ID-10 #RQ-7', async () => {
    const outcomes1: Array<unknown> = [];
    const script1: FakeTurnScript = async (t) => {
      t.emit({
        t: 'request.opened',
        requestId: 'headless-deny-1',
        kind: 'tool_approval',
        title: 'Run restricted shell',
        risk: { writes: true, elevated: true },
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      });
      outcomes1.push(await t.waitDecision('headless-deny-1'));
    };

    // Empty config (only built-in default:request-lifecycle): headless restricted turn MUST auto-deny!
    const wEmpty = await daemon({
      script: script1,
      harnessRegistry: coreRegistries().harnessRegistry,
      raw: {
        policy: { owners: ['local:me'] },
        agents: { 'worker-agent': { harness: EMBEDDED_HARNESS, profile: 'restricted' } },
        defaultAgent: 'worker-agent',
      },
    });
    const headlessOrigin = wEmpty.gw.localOrigin('s:headless-empty');
    const laneEmpty = wEmpty.gw.lane('s:headless-empty');
    await laneEmpty.command({
      type: 'input',
      sessionKey: 's:headless-empty',
      input: {
        inputId: 'in-headless-empty',
        origin: headlessOrigin,
        content: [{ type: 'text', text: 'run' }],
        replyRoute: null,
        source: { kind: 'owner_device' },
        channelContext: { channel: 'local' },
      },
      mode: 'queue',
    });
    await until(() => outcomes1.length === 1, 3000);
    expect(outcomes1[0]).toMatchObject({ kind: 'deny' });

    // Native rule with running channel upgrades headless restricted turn to human!
    const chatChannel = new FakeChannel('chat-channel', CARD_CAPS);
    const outcomes2: Array<unknown> = [];
    const script2: FakeTurnScript = async (t) => {
      t.emit({
        t: 'request.opened',
        requestId: 'headless-upgrade-1',
        kind: 'tool_approval',
        title: 'Run restricted shell with rule',
        risk: { writes: true, elevated: true },
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      });
      outcomes2.push(await t.waitDecision('headless-upgrade-1'));
    };
    const wRule = await daemon({
      script: script2,
      harnessRegistry: coreRegistries().harnessRegistry,
      moreChannels: [chatChannel],
      raw: {
        policy: { owners: ['chat-channel:alice', 'local:me'] },
        agents: { 'worker-agent': { harness: EMBEDDED_HARNESS, profile: 'restricted' } },
        defaultAgent: 'worker-agent',
        rules: [
          {
            id: 'headless-channel-rule',
            on: ['request'],
            steps: [
              {
                after: '200ms',
                target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-owner' },
                standing: 'answer',
              },
              { after: '5000ms', target: { kind: 'expire' } },
            ],
          },
        ],
      },
    });
    const cRule = await wRule.client();
    const laneRule = wRule.gw.lane('s:headless-rule');
    await laneRule.command({
      type: 'input',
      sessionKey: 's:headless-rule',
      input: {
        inputId: 'in-headless-rule',
        origin: wRule.gw.localOrigin('s:headless-rule'),
        content: [{ type: 'text', text: 'run' }],
        replyRoute: null,
        source: { kind: 'owner_device' },
        channelContext: { channel: 'local' },
      },
      mode: 'queue',
    });
    await until(() => chatChannel.sent.length === 1, 3000);
    expect(outcomes2).toHaveLength(0);
    await cRule.command({
      type: 'resolve',
      sessionKey: 's:headless-rule',
      requestId: 'headless-upgrade-1',
      decision: { kind: 'allow_once' },
    });
    await until(() => outcomes2.length === 1, 3000);
    expect(outcomes2[0]).toEqual({ kind: 'allow_once' });
    cRule.close();
  });

  it('reuses shortNum across :step: pushes on buttonless DMs and closes all receipts across editable & non-editable channels #FD-4 #FD-5 #RQ-7', async () => {
    const cardChannel = new FakeChannel('card-channel', CARD_CAPS);
    const dmChannel = new FakeChannel('dm-channel', DM_TEXT_CAPS);
    const script: FakeTurnScript = async (t) => {
      t.emit({
        t: 'request.opened',
        requestId: 'req-dm-steps',
        kind: 'tool_approval',
        title: 'Approve build publish',
        risk: { writes: true },
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      });
      await t.waitDecision('req-dm-steps');
    };

    const w = await daemon({
      script,
      harnessRegistry: coreRegistries().harnessRegistry,
      moreChannels: [cardChannel, dmChannel],
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['card-channel:alice', 'dm-channel:alice', 'local:me'], routes: [] }),
      },
      raw: {
        policy: { owners: ['card-channel:alice', 'dm-channel:alice', 'local:me'] },
        agents: { 'worker-agent': { harness: EMBEDDED_HARNESS } },
        defaultAgent: 'worker-agent',
        rules: [
          {
            id: 'multi-surface',
            on: ['request'],
            steps: [
              { after: '400ms', target: { kind: 'channel', channel: 'card-channel', account: 'default', conversationId: 'c-card' }, standing: 'answer' },
              { after: '400ms', target: { kind: 'channel', channel: 'dm-channel', account: 'default', conversationId: 'c-dm' }, standing: 'answer' },
              { after: '1200ms', target: { kind: 'channel', channel: 'card-channel', account: 'default', conversationId: 'c-card' }, standing: 'answer' },
              { after: '1200ms', target: { kind: 'channel', channel: 'dm-channel', account: 'default', conversationId: 'c-dm' }, standing: 'answer' },
              { after: '8000ms', target: { kind: 'expire' } },
            ],
          },
        ],
      },
    });

    const c = await w.client();
    await c.command({ type: 'input', sessionKey: 's:dm-steps', input: { content: [{ type: 'text', text: 'publish' }] }, mode: 'queue' });

    // Wait for both step 1 (initial) and step 2 (reminder) on both channels
    await until(() => cardChannel.sent.length === 2 && dmChannel.sent.length === 2, 5000);

    // Inspect raw meta_json in feed_deliveries: both dm-channel `:step:` rows reuse the exact same shortNum = 1!
    const dmRows = w.gw.records.db
      .prepare(`SELECT item_key, meta_json FROM feed_deliveries WHERE request_id = 'req-dm-steps' AND channel = 'dm-channel' ORDER BY sent_at ASC`)
      .all() as Array<{ item_key: string; meta_json: string }>;
    expect(dmRows).toHaveLength(2);
    expect(dmRows[0]!.item_key).toMatch(/:step:multi-surface:1$/);
    expect(dmRows[1]!.item_key).toMatch(/:step:multi-surface:3$/);
    const meta0 = JSON.parse(dmRows[0]!.meta_json) as { shortNum?: number; stage?: string };
    const meta1 = JSON.parse(dmRows[1]!.meta_json) as { shortNum?: number; stage?: string; reminderIndex?: number };
    expect(meta0.shortNum).toBe(1);
    expect(meta0.stage).toBe('initial');
    expect(meta1.shortNum).toBe(1);
    expect(meta1.stage).toBe('reminder');
    expect(meta1.reminderIndex).toBe(1);

    // Resolve via bare DM reply "1" (allow_once) — must deduplicate both `:step:` receipts cleanly!
    const dmReplyRes = await dmChannel.inject({
      id: 'dm-reply-1',
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      conversation: { kind: 'dm', id: 'c-dm' },
      text: '1',
    });
    expect(dmReplyRes.accepted).toBe(true);
    await until(() => w.gw.hub.snapshot('s:dm-steps').pendingRequests.length === 0, 3000);

    // FD-5 cross-surface close:
    // - editable card-channel edits BOTH open messages in-place (2 edits)
    // - non-editable dm-channel sends AT MOST ONE concise settlement follow-up (total 3 messages: step1 + step2 + 1 close follow-up)
    await asyncUntil(async () => {
      const ds = (await c.deliveriesList({ requestId: 'req-dm-steps' })).deliveries;
      return ds.length === 4 && ds.every((d: FeedDelivery) => d.status === 'closed');
    }, 4000);
    await until(() => cardChannel.sent[0]!.edits.length === 1 && cardChannel.sent[1]!.edits.length === 1, 3000);
    expect(dmChannel.sent).toHaveLength(3);
    expect(dmChannel.sent[2]!.msg.text).toContain('Resolved: Approve build publish');
    c.close();
  });

  it('migrates additive request_wait_state columns idempotently, preserves MIN_READER_VERSION = 1, and exempts answered_by_json rows from prune() #TS-7 #RQ-7', () => {
    expect(MIN_READER_VERSION).toBe(1);

    // Simulate a pre-Part-B SQLite table without the 11 new additive columns.
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE request_wait_state (
        session_key TEXT NOT NULL,
        turn_key TEXT NOT NULL,
        request_id TEXT NOT NULL,
        state TEXT NOT NULL,
        opened_at INTEGER NOT NULL,
        waiting_since INTEGER NOT NULL,
        risk_level TEXT NOT NULL,
        next_action TEXT,
        next_action_at INTEGER,
        reminder_stage INTEGER NOT NULL DEFAULT 0,
        reminded_at_json TEXT,
        default_at INTEGER,
        expires_at INTEGER,
        agent_session_key TEXT,
        appointment_id TEXT,
        appointed_by TEXT,
        agent_deadline_at INTEGER,
        review_token_hash TEXT,
        review_input_id TEXT,
        dispatch_id TEXT,
        pass_up_note TEXT,
        pass_up_reason TEXT,
        parked_resume_hint TEXT,
        settled_at INTEGER,
        settled_reason TEXT,
        request_kind TEXT,
        request_title TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (session_key, turn_key, request_id)
      ) WITHOUT ROWID;
    `);

    const store = new RequestWaitStore({ db });
    const cols = new Set((db.prepare('PRAGMA table_info(request_wait_state)').all() as Array<{ name: string }>).map((c) => c.name));
    for (const expected of [
      'rule_step_index',
      'executed_steps_json',
      'grant_scope_json',
      'answered_by_json',
      'decision_json',
      'answer_note',
      'overturn_status',
      'overturned_at',
      'overturned_by',
      'overturn_note',
      'overturn_input_id',
    ]) {
      expect(cols.has(expected)).toBe(true);
    }

    // Re-instantiating on the same DB is idempotent.
    const store2 = new RequestWaitStore({ db });
    const oldTs = 1_000;
    store2.markSettled({
      sessionKey: 's:plain',
      turnKey: 't1',
      requestId: 'r-plain',
      state: 'answered',
      settledAt: oldTs,
      openedAt: oldTs,
      updatedAt: oldTs,
    });
    store2.markSettled({
      sessionKey: 's:agent-audit',
      turnKey: 't1',
      requestId: 'r-agent',
      state: 'answered',
      settledAt: oldTs,
      openedAt: oldTs,
      updatedAt: oldTs,
    });
    db.prepare(`UPDATE request_wait_state SET answered_by_json = ? WHERE request_id = 'r-agent'`).run(
      JSON.stringify({ kind: 'agent', id: 'session:s:helper' }),
    );

    const pruned = store2.prune(oldTs + 10_000);
    expect(pruned).toBe(1);
    expect(store2.get('s:plain', 't1', 'r-plain')).toBeUndefined();
    expect(store2.get('s:agent-audit', 't1', 'r-agent')).toBeDefined();
    store.close();
    db.close();
  });

  it('preserves legacy feed.routes reminders when mixed with native timed rules, and suppresses already-sent pre-Part-B stages #RQ-7 #FD-1 #TS-7', async () => {
    const chatChannel = new FakeChannel('chat-channel', CARD_CAPS);
    const botChannel = new FakeChannel('bot-channel', CARD_CAPS);

    const script: FakeTurnScript = async (t) => {
      t.emit({
        t: 'request.opened',
        requestId: 'req-mixed-legacy',
        kind: 'tool_approval',
        title: 'Mixed native + legacy approval',
        risk: { writes: true, elevated: true },
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      });
      await t.waitDecision('req-mixed-legacy');
    };

    const w = await daemon({
      script,
      harnessRegistry: coreRegistries().harnessRegistry,
      moreChannels: [chatChannel, botChannel],
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['chat-channel:alice', 'bot-channel:alice', 'local:me'], routes: [] }),
      },
      raw: {
        policy: { owners: ['chat-channel:alice', 'bot-channel:alice', 'local:me'] },
        agents: { 'worker-agent': { harness: EMBEDDED_HARNESS } },
        defaultAgent: 'worker-agent',
        // Legacy `feed.routes` with default `[10m, 2h]` reminders (`push: 'on_reminder'`)
        feed: {
          routes: [
            {
              id: 'legacy-bot',
              when: ['request'],
              to: { channel: 'bot-channel', account: 'default', conversationId: 'c-bot' },
              push: 'on_reminder',
              enabled: true,
            },
          ],
        },
        // Native timed rule firing at `30s` and `2m` BEFORE legacy `10m` and `2h`
        rules: [
          {
            id: 'native-chat',
            on: ['request'],
            steps: [
              { after: '30s', target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'c-chat' }, standing: 'answer' },
              { after: '2m', target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'c-chat' }, standing: 'answer' },
            ],
          },
        ],
      },
    });

    const c = await w.client();
    await c.command({ type: 'input', sessionKey: 's:mixed', input: { content: [{ type: 'text', text: 'check' }] }, mode: 'queue' });
    await until(() => w.gw.hub.snapshot('s:mixed').pendingRequests.length === 1, 3000);
    const snap = w.gw.hub.snapshot('s:mixed');
    const req = snap.pendingRequests[0]!;
    const turnId = snap.turn!.turnId;
    const t0 = Date.now();
    const baseQuery = {
      sessionKey: 's:mixed',
      turnId,
      turnKey: turnId,
      requestId: req.requestId,
      request: req,
      resolver: req.resolver!,
      ctx: {
        sessionKey: 's:mixed',
        turnId,
        run: { harness: 'fake', model: 'm', profile: 'default' as const },
        inputs: [],
        replyRoute: null,
        deliveries: [],
      },
      openedAt: t0,
      waitingSince: t0,
      riskLevel: 'high' as const,
      reminderStage: 0,
    };

    // 1. Fire native step 1 at `30s`: bumps `reminder_stage` to 1
    const r30 = await w.gw.ioRuleEngine.fireSteps({ ...baseQuery, now: t0 + 30_000 });
    expect(r30.delivered).toBe(true);
    expect(r30.reminderStage).toBe(1);
    await until(() => chatChannel.sent.length === 1, 3000);

    // 2. Fire native step 2 at `2m`: bumps `reminder_stage` to 2
    const r2m = await w.gw.ioRuleEngine.fireSteps({ ...baseQuery, now: t0 + 120_000, reminderStage: 1 });
    expect(r2m.delivered).toBe(true);
    expect(r2m.reminderStage).toBe(2);
    await until(() => chatChannel.sent.length === 2, 3000);

    // 3. Next milestone MUST still be legacy `bot-channel@10m` (NOT dropped!)
    const nextBefore10m = w.gw.ioRuleEngine.nextMilestone({ ...baseQuery, now: t0 + 121_000, reminderStage: 2 });
    expect(nextBefore10m).toMatchObject({ action: 'deliver_steps', at: t0 + 600_000 });

    // 4. Fire legacy `bot-channel@10m` (`:rem:1`): delivered cleanly!
    const r10m = await w.gw.ioRuleEngine.fireSteps({ ...baseQuery, now: t0 + 600_000, reminderStage: 2 });
    expect(r10m.delivered).toBe(true);
    await until(() => botChannel.sent.length === 1, 3000);

    // 5. Next milestone MUST be legacy `bot-channel@2h` (`:rem:2`)!
    const nextBefore2h = w.gw.ioRuleEngine.nextMilestone({ ...baseQuery, now: t0 + 601_000, reminderStage: 2 });
    expect(nextBefore2h).toMatchObject({ action: 'deliver_steps', at: t0 + 7_200_000 });

    const r2h = await w.gw.ioRuleEngine.fireSteps({ ...baseQuery, now: t0 + 7_200_000, reminderStage: 2 });
    expect(r2h.delivered).toBe(true);
    await until(() => botChannel.sent.length === 2, 3000);

    const botDeliveries = (await c.deliveriesList({ requestId: 'req-mixed-legacy' })).deliveries
      .filter((d) => d.channel === 'bot-channel')
      .sort((a, b) => a.sentAt - b.sentAt);
    expect(botDeliveries.map((d) => d.itemKey.split(':').slice(-2).join(':'))).toEqual(['rem:1', 'rem:2']);

    // 6. Pre-Part-B upgraded row fallback: empty `executed_steps_json` + `reminder_stage = 1`
    //    suppresses `rem:1` and backfills it when `rem:2` commits so `rem:1` never re-fires!
    w.gw.records.db
      .prepare(`UPDATE request_wait_state SET executed_steps_json = NULL, reminder_stage = 1 WHERE session_key = ? AND turn_key = ? AND request_id = ?`)
      .run('s:mixed', turnId, 'req-mixed-legacy');
    const preUpgradeNext = w.gw.ioRuleEngine.nextMilestone({ ...baseQuery, now: t0 + 15 * 60_000, reminderStage: 1 });
    // Only native steps are overdue at 15m (rem:1 is suppressed via legacy fallback), and after overdue
    // native steps the next future milestone is rem:2 at 2h (NOT rem:1)!
    expect(preUpgradeNext?.meta?.nextActionAt).toBe(t0 + 7_200_000);

    await c.command({ type: 'resolve', sessionKey: 's:mixed', requestId: 'req-mixed-legacy', decision: { kind: 'deny' } });
    c.close();
  });

  it('normalizes omitted vs "default" account in overdue catch-up so the latest step wins per destination #RQ-7 #FD-1', async () => {
    const chatChannel = new FakeChannel('chat-channel', CARD_CAPS);
    const script: FakeTurnScript = async (t) => {
      t.emit({
        t: 'request.opened',
        requestId: 'req-norm-acct',
        kind: 'tool_approval',
        title: 'Account normalization check',
        risk: { writes: true, elevated: true },
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      });
      await t.waitDecision('req-norm-acct');
    };

    const w = await daemon({
      script,
      harnessRegistry: coreRegistries().harnessRegistry,
      moreChannels: [chatChannel],
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['chat-channel:alice', 'local:me'], routes: [] }),
      },
      raw: {
        policy: { owners: ['chat-channel:alice', 'local:me'] },
        agents: { 'worker-agent': { harness: EMBEDDED_HARNESS } },
        defaultAgent: 'worker-agent',
        rules: [
          {
            id: 'rule-omitted-acct',
            on: ['request'],
            steps: [{ after: '30s', target: { kind: 'channel', channel: 'chat-channel', conversationId: 'c-same' }, standing: 'answer' }],
          },
          {
            id: 'rule-default-acct',
            on: ['request'],
            steps: [
              {
                after: '2h',
                target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'c-same' },
                standing: 'answer',
              },
            ],
          },
        ],
      },
    });

    const c = await w.client();
    await c.command({ type: 'input', sessionKey: 's:norm-acct', input: { content: [{ type: 'text', text: 'go' }] }, mode: 'queue' });
    await until(() => w.gw.hub.snapshot('s:norm-acct').pendingRequests.length === 1, 3000);
    const snap = w.gw.hub.snapshot('s:norm-acct');
    const req = snap.pendingRequests[0]!;
    const turnId = snap.turn!.turnId;
    const now = Date.now();
    const threeHoursAgo = now - 3 * 3_600_000;

    // Both 30s (omitted account) and 2h (account: 'default') are overdue for the same destination:
    // MUST group together and deliver ONLY the latest 2h step (`rule-default-acct:0`), NEVER the earlier 30s step!
    const fired = await w.gw.ioRuleEngine.fireSteps({
      sessionKey: 's:norm-acct',
      turnId,
      turnKey: turnId,
      requestId: req.requestId,
      request: req,
      resolver: req.resolver!,
      ctx: {
        sessionKey: 's:norm-acct',
        turnId,
        run: { harness: 'fake', model: 'm', profile: 'default' as const },
        inputs: [],
        replyRoute: null,
        deliveries: [],
      },
      openedAt: threeHoursAgo,
      waitingSince: threeHoursAgo,
      now,
      riskLevel: 'high',
      reminderStage: 0,
    });
    expect(fired.delivered).toBe(true);
    await until(() => chatChannel.sent.length === 1, 3000);
    expect(chatChannel.sent).toHaveLength(1);
    const ds = (await c.deliveriesList({ requestId: 'req-norm-acct' })).deliveries;
    expect(ds).toHaveLength(1);
    expect(ds[0]!.itemKey).toMatch(/:step:rule-default-acct:0$/);

    await c.command({ type: 'resolve', sessionKey: 's:norm-acct', requestId: 'req-norm-acct', decision: { kind: 'deny' } });
    c.close();
  });

  it('upgrades headless owner requests for negative-priority operator inbox answer rules collapsed behind default:request-lifecycle #ID-10 #RQ-7', async () => {
    const outcomes: Array<unknown> = [];
    const script: FakeTurnScript = async (t) => {
      t.emit({
        t: 'request.opened',
        requestId: 'headless-neg-prio',
        kind: 'tool_approval',
        title: 'Negative-priority operator inbox rule',
        risk: { writes: true, elevated: true },
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      });
      outcomes.push(await t.waitDecision('headless-neg-prio'));
    };

    const w = await daemon({
      script,
      harnessRegistry: coreRegistries().harnessRegistry,
      raw: {
        policy: { owners: ['local:me'] },
        agents: { 'worker-agent': { harness: EMBEDDED_HARNESS, profile: 'restricted' } },
        defaultAgent: 'worker-agent',
        rules: [
          {
            id: 'low-prio-inbox',
            priority: -10,
            on: ['request'],
            steps: [
              { after: '0s', target: { kind: 'inbox' }, standing: 'answer' },
              { after: '1h', target: { kind: 'expire' } },
            ],
          },
        ],
      },
    });
    const c = await w.client();
    const lane = w.gw.lane('s:headless-neg-prio');
    await lane.command({
      type: 'input',
      sessionKey: 's:headless-neg-prio',
      input: {
        inputId: 'in-headless-neg-prio',
        origin: w.gw.localOrigin('s:headless-neg-prio'),
        content: [{ type: 'text', text: 'run' }],
        replyRoute: null,
        source: { kind: 'owner_device' },
        channelContext: { channel: 'local' },
      },
      mode: 'queue',
    });

    // Must upgrade to human-waiting rather than auto-denying!
    await until(() => w.gw.hub.snapshot('s:headless-neg-prio').pendingRequests.length === 1, 3000);
    expect(outcomes).toHaveLength(0);
    await c.command({
      type: 'resolve',
      sessionKey: 's:headless-neg-prio',
      requestId: 'headless-neg-prio',
      decision: { kind: 'allow_once' },
    });
    await until(() => outcomes.length === 1, 3000);
    expect(outcomes[0]).toEqual({ kind: 'allow_once' });
    c.close();
  });

  it('refreshes now timestamp when replaying buffered deliverRuleRequestSteps during markChannelsReady() #RQ-7 #FD-1', async () => {
    const chatChannel = new FakeChannel('chat-channel', CARD_CAPS);
    const script: FakeTurnScript = async (t) => {
      t.emit({
        t: 'request.opened',
        requestId: 'req-buf-now',
        kind: 'tool_approval',
        title: 'Buffered rule step timestamp check',
        risk: { writes: true },
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      });
      await t.waitDecision('req-buf-now');
    };

    const w = await daemon({
      script,
      harnessRegistry: coreRegistries().harnessRegistry,
      moreChannels: [chatChannel],
      policy: {
        resolve: async () => ({ kind: 'human', principals: ['chat-channel:alice', 'local:me'], routes: [] }),
      },
      raw: {
        policy: { owners: ['chat-channel:alice', 'local:me'] },
        agents: { 'worker-agent': { harness: EMBEDDED_HARNESS } },
        defaultAgent: 'worker-agent',
        rules: [
          {
            id: 'buf-rule',
            on: ['request'],
            steps: [
              { after: '1h', target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'c-buf' }, standing: 'answer' },
            ],
          },
        ],
      },
    });
    const c = await w.client();
    await c.command({ type: 'input', sessionKey: 's:buf-now', input: { content: [{ type: 'text', text: 'go' }] }, mode: 'queue' });
    await until(() => w.gw.hub.snapshot('s:buf-now').pendingRequests.length === 1, 3000);
    const snap = w.gw.hub.snapshot('s:buf-now');
    const req = snap.pendingRequests[0]!;
    const turnId = snap.turn!.turnId;

    // Simulate buffering a rule step with a stale `now` before channels become ready, then draining.
    const fd = w.gw.feedDeliverer as unknown as { channelsReady: boolean };
    fd.channelsReady = false;
    const staleNow = Date.now() - 60_000;
    const res = w.gw.feedDeliverer.deliverRuleRequestSteps({
      sessionKey: 's:buf-now',
      turnId,
      turnKey: turnId,
      request: req,
      openedAt: staleNow - 3_600_000,
      waitingSince: staleNow - 3_600_000,
      now: staleNow,
      riskLevel: 'low',
      steps: [
        {
          ruleId: 'buf-rule',
          canonicalRuleId: 'buf-rule',
          stepIndex: 0,
          stepKey: 'step:buf-rule:0',
          afterMs: 3_600_000,
          target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'c-buf' },
          isLegacy: false,
        },
      ],
      executedStepKeys: ['step:buf-rule:0@chat-channel|default|c-buf|'],
      isTimedStep: true,
      nextReminderStage: 1,
    });
    expect(res.committed).toBe(false);

    const beforeDrain = Date.now();
    w.gw.feedDeliverer.start();
    await until(() => chatChannel.sent.length === 1, 3000);

    const ds = (await c.deliveriesList({ requestId: 'req-buf-now' })).deliveries;
    expect(ds).toHaveLength(1);
    expect(ds[0]!.sentAt).toBeGreaterThanOrEqual(beforeDrain);
    const ws = w.gw.requestWait.get('s:buf-now', turnId, 'req-buf-now');
    expect(ws?.remindedAt[0]).toBeGreaterThanOrEqual(beforeDrain);

    await c.command({ type: 'resolve', sessionKey: 's:buf-now', requestId: 'req-buf-now', decision: { kind: 'deny' } });
    c.close();
  });

  it('routes followed (observed) session failures like hosted ones (decision 68), honors when.origin and when.watched (including completing waits), and folds notice bursts generically #IR-1 #IR-2 #FD-1', async () => {
    const chatChannel = new FakeChannel('chat-channel', DM_TEXT_CAPS);
    const script: FakeTurnScript = async (t) => {
      t.emit({ t: 'error', code: 'boom', message: 'simulated failure', retryable: false });
      throw new Error('simulated failure');
    };

    const w = await daemon({
      script,
      harnessRegistry: coreRegistries().harnessRegistry,
      moreChannels: [chatChannel],
      raw: {
        policy: { owners: ['chat-channel:alice', 'local:me'] },
        agents: { 'worker-agent': { harness: EMBEDDED_HARNESS } },
        defaultAgent: 'worker-agent',
        rules: [
          {
            id: 'owner-failures',
            label: 'chat-channel',
            on: ['failed'],
            steps: [
              { after: '0s', target: { kind: 'inbox' }, standing: 'observe' },
              {
                after: '0s',
                target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-owner' },
                standing: 'observe',
                burst: { maxPerWindow: 2, window: '1s' },
              },
            ],
          },
          {
            id: 'watched-failures',
            label: 'chat-channel',
            on: ['failed'],
            when: { origin: ['hosted'], watched: true },
            steps: [
              { after: '0s', target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-watched' }, standing: 'observe' },
            ],
          },
        ],
      },
    });

    const c = await w.client();

    // 1. Dry-run `rules.test`: an observed failure gets the same inbox and channel steps as a hosted one; `when.origin`/`when.watched` still scope rules
    const dryObs = await c.rulesTest({ event: 'failed', sessionKey: 'observe:term-1' });
    expect(dryObs.plan.inbox).toBe(true);
    expect(dryObs.plan.channelSteps.map((s) => s.ruleId)).toEqual(['owner-failures']);
    expect(dryObs.plan.skipped.some((s) => s.code === 'observed_failure_no_channel_push')).toBe(false);

    // SQLite round-trip of `when.origin`, `when.watched`, and `step.burst` via `rules.add` -> `rules.list`
    await c.rulesAdd({
      id: 'roundtrip-e',
      on: ['letter'],
      when: { origin: ['hosted'], watched: true },
      steps: [
        {
          after: '0s',
          target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-rt' },
          standing: 'observe',
          burst: { maxPerWindow: 4, window: '30s' },
        },
      ],
    });
    const rtRule = (await c.rulesList()).rules.find((r) => r.id === 'roundtrip-e');
    expect(rtRule?.when).toEqual({ origin: ['hosted'], watched: true });
    expect(rtRule?.steps[0]?.burst).toEqual({ maxPerWindow: 4, window: 30_000 });
    await c.rulesRemove('roundtrip-e');

    // 2. Non-`observe:` merely-followed terminal session vs pane-hosted (`origin: 'pane'`) session:
    // Seed an observed non-`observe:` session and a pane-hosted session in the session log/index.
    w.gw.hub.append('term-adopted:1', {
      ts: Date.now(),
      body: {
        t: 'session.bound',
        harness: 'adopted-term',
        nativeId: 'nat-obs-1',
        observe: { origin: 'session', answers: 'screen' },
      },
    });
    w.gw.hub.append('pane-hosted:1', {
      ts: Date.now(),
      body: {
        t: 'session.bound',
        harness: EMBEDDED_HARNESS,
        nativeId: 'nat-pane-1',
        observe: { origin: 'pane', answers: 'screen' },
      },
    });
    // Followed sessions (`observe:term-1` AND non-`observe:` `term-adopted:1`) reach the inbox and the channel like hosted ones.
    w.gw.waits.addOwnerNotice(
      'obs-fail-1',
      { code: 'turn.failed', text: 'Observed terminal turn failed' },
      'observe:term-1',
    );
    w.gw.waits.addOwnerNotice(
      'obs-fail-adopted',
      { code: 'turn.failed', text: 'Adopted observed terminal failed' },
      'term-adopted:1',
    );
    await until(() => chatChannel.sent.filter((m) => m.route.conversationId === 'dm-owner').length === 2, 3000);
    expect(chatChannel.sent.filter((m) => m.route.conversationId === 'dm-watched')).toHaveLength(0);
    const inbox1 = await c.noticesRead({ includeRead: true });
    expect(inbox1.notices.some((n) => n.eventId === 'obs-fail-1')).toBe(true);
    expect(inbox1.notices.some((n) => n.eventId === 'obs-fail-adopted')).toBe(true);

    // Pane-hosted session (`observe.origin === 'pane'`) is treated as `hosted` and DOES push!
    const dryPane = await c.rulesTest({ event: 'failed', sessionKey: 'pane-hosted:1' });
    expect(dryPane.plan.channelSteps).toHaveLength(1);
    expect(dryPane.plan.skipped.some((s) => s.code === 'observed_failure_no_channel_push')).toBe(false);

    // 3. A rule with `when.origin: ['observed']` adds its own channel for observed failures
    await c.rulesAdd({
      id: 'opt-in-observed-fail',
      on: ['failed'],
      when: { origin: ['observed'] },
      steps: [
        {
          after: '0s',
          target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-obs-optin' },
          standing: 'observe',
        },
      ],
    });
    w.gw.waits.addOwnerNotice(
      'obs-fail-2',
      { code: 'turn.failed', text: 'Observed terminal turn failed after opt-in' },
      'observe:term-1',
    );
    await until(() => chatChannel.sent.some((m) => m.route.conversationId === 'dm-obs-optin'), 3000);
    await c.rulesRemove('opt-in-observed-fail');

    // 4. Live one-shot wait (`until: 'turn'`): when the watched turn fails, `WaitRegistry.deliver()`
    // transitions the wait to `'done'` BEFORE calling `onOwnerNotice`, yet `when: { watched: true }`
    // MUST still match and push to `dm-watched`!
    await c.waitAdd({
      child: { sessionKey: 's:watched-turn' },
      until: 'turn',
      waiter: { person: 'local:me', route: 'none' },
    });
    await c.command({
      type: 'input',
      sessionKey: 's:watched-turn',
      input: { content: [{ type: 'text', text: 'trigger watched failure' }] },
      mode: 'queue',
    });
    await until(() => chatChannel.sent.some((m) => m.route.conversationId === 'dm-watched'), 4000);

    // 5. Generic channel-agnostic notice burst folding on a real indexed session (with agent name):
    // Emit 6 hosted `failed` notices on `s:watched-turn` (which has agent `worker-agent` in the index)
    // inside a fresh window on a dedicated destination so counts are isolated:
    await c.rulesAdd({
      id: 'burst-isolated',
      on: ['notice'],
      steps: [
        {
          after: '0s',
          target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-burst' },
          standing: 'observe',
          burst: { maxPerWindow: 2, window: '1s' },
        },
      ],
    });
    for (let i = 1; i <= 6; i++) {
      w.gw.waits.addOwnerNotice(
        `burst-note-${i}`,
        { code: 'custom.note', text: `Hosted notice #${i}` },
        's:watched-turn',
      );
    }
    await until(() => chatChannel.sent.filter((m) => m.route.conversationId === 'dm-burst').length === 2, 3000);
    await new Promise((r) => setTimeout(r, 150));
    expect(chatChannel.sent.filter((m) => m.route.conversationId === 'dm-burst')).toHaveLength(2);

    // Wait for burst window (1s) to flush the single "+4 more" summary
    await until(
      () =>
        chatChannel.sent.some(
          (m) => m.route.conversationId === 'dm-burst' && m.msg.text.includes('+4 more notice notices'),
        ),
      3500,
    );
    const dmBurstMsgs = chatChannel.sent.filter((m) => m.route.conversationId === 'dm-burst');
    expect(dmBurstMsgs).toHaveLength(3);
    expect(dmBurstMsgs[2]!.msg.text).toContain('see inbox / aio notify');
    expect(dmBurstMsgs[2]!.msg.text).toContain('(worker-agent)');

    // Inspect SQLite `feed_deliveries` rows: folded notices have `meta.folded = true`,
    // summary has `meta.burstSummary = true, foldedCount = 4`, and `session_key` is the REAL
    // sessionKey `'s:watched-turn'` (NOT display label `'worker-agent'`)!
    const rows = w.gw.records.db
      .prepare(`SELECT session_key, status, meta_json FROM feed_deliveries WHERE conversation_id = 'dm-burst' ORDER BY sent_at ASC`)
      .all() as Array<{ session_key: string; status: string; meta_json: string }>;
    expect(rows).toHaveLength(7); // 2 sent + 4 folded + 1 summary
    const foldedRows = rows.filter((r) => (JSON.parse(r.meta_json) as { folded?: boolean }).folded === true);
    expect(foldedRows).toHaveLength(4);
    expect(foldedRows.every((r) => r.status === 'sent' && r.session_key === 's:watched-turn')).toBe(true);
    const summaryRow = rows.find((r) => (JSON.parse(r.meta_json) as { burstSummary?: boolean }).burstSummary === true);
    expect(summaryRow).toBeDefined();
    expect(summaryRow!.session_key).toBe('s:watched-turn');
    expect((JSON.parse(summaryRow!.meta_json) as { foldedCount?: number }).foldedCount).toBe(4);

    // Every single one of the 6 notices is intact in the owner inbox
    const inboxAll = await c.noticesRead({ includeRead: true });
    for (let i = 1; i <= 6; i++) {
      expect(inboxAll.notices.some((n) => n.eventId === `burst-note-${i}`)).toBe(true);
    }

    // 6. Critical recovery notices (`delivery_uncertain`) are NEVER folded even inside a saturated burst window,
    // and graceful `stop()` flushes pending folded summaries before shutdown!
    w.gw.waits.addOwnerNotice('burst-w2-1', { code: 'custom.note', text: 'W2 #1' }, 's:watched-turn');
    w.gw.waits.addOwnerNotice('burst-w2-2', { code: 'custom.note', text: 'W2 #2' }, 's:watched-turn');
    w.gw.waits.addOwnerNotice('burst-w2-3', { code: 'custom.note', text: 'W2 #3 (folded)' }, 's:watched-turn');
    w.gw.waits.addOwnerNotice(
      'crit-uncertain-1',
      { code: 'delivery_uncertain', text: 'Critical delivery uncertain alert' },
      's:watched-turn',
    );
    await until(
      () =>
        chatChannel.sent.some(
          (m) => m.route.conversationId === 'dm-owner' && m.msg.text.includes('Critical delivery uncertain alert'),
        ),
      3000,
    );
    await until(
      () =>
        chatChannel.sent.some(
          (m) => m.route.conversationId === 'dm-burst' && m.msg.text.includes('Critical delivery uncertain alert'),
        ) && chatChannel.sent.filter((m) => m.route.conversationId === 'dm-burst').length === 6,
      3000,
    );
    expect(
      chatChannel.sent.some(
        (m) => m.route.conversationId === 'dm-burst' && m.msg.text.includes('W2 #3 (folded)'),
      ),
    ).toBe(false);
    // Stop immediately BEFORE the 1s window expires: `stop()` flushes the pending `+1 more` summary cleanly!
    c.close();
    await w.gw.stop();
    expect(
      chatChannel.sent.some(
        (m) => m.route.conversationId === 'dm-burst' && m.msg.text.includes('+1 more notice notice'),
      ),
    ).toBe(true);
  });
});
