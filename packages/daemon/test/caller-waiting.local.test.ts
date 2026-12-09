import { describe, expect, it } from 'vitest';
import type { ChannelCaps } from '@agents-io/protocol';
import { FakeChannel, defaultChannelCaps, type FakeTurnScript } from '@agents-io/testkit';
import { coreRegistries, EMBEDDED_HARNESS } from '@agents-io/kernel';
import { daemon, until } from './helpers.js';

const CARD_CAPS: ChannelCaps = {
  ...defaultChannelCaps,
  edit: true,
  buttons: true,
  approvals: 'buttons',
  defaultTier: 'card',
};

describe('Live waiting caller IO-rule suppression', () => {
  it('suppresses owner request reminders, owner inbox failed notice, and owner-hosted-failed channel while a blocking caller is live; explains via rules.test', async () => {
    const chatChannel = new FakeChannel('chat-channel', CARD_CAPS);
    let failTurn!: () => void;

    const script: FakeTurnScript = async (t) => {
      t.emit({
        t: 'request.opened',
        requestId: 'req-live-caller',
        kind: 'tool_approval',
        title: 'Approve workspace command',
        risk: { writes: true, elevated: false },
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      });
      await new Promise<void>((resolve, reject) => {
        failTurn = () => reject(new Error('session force-closed'));
        t.signal.addEventListener('abort', () => resolve(), { once: true });
        void t.waitDecision('req-live-caller').then(() => resolve(), () => resolve());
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
            label: 'owner-requests',
            on: ['request'],
            steps: [
              { after: '0s', target: { kind: 'inbox' }, standing: 'answer' },
              {
                after: '120ms',
                target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-owner' },
                standing: 'answer',
              },
            ],
          },
          {
            id: 'owner-hosted-failed',
            label: 'owner-hosted-failed',
            on: ['failed'],
            when: { origin: ['hosted'] },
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

    // Dedicated blocking caller connection (`aio new` with input, no `--detach`)
    const caller = await w.client();
    const observer = await w.client();

    const created = await caller.createSession({
      agent: 'worker-agent',
      input: { content: [{ type: 'text', text: 'check status' }] },
      callerWaits: true,
    });
    const sessionKey = created.sessionKey;
    const sub = await caller.subscribe({ sessionKey, tier: 'card', fromSeq: 0, callerWaits: true });

    // Request opens and is visible in `aio requests`, with no owner reminder scheduled.
    await until(() => w.gw.hub.snapshot(sessionKey).pendingRequests.length === 1, 3000);
    const openReqs = await observer.requestsList({ sessionKey });
    expect(openReqs.requests).toHaveLength(1);
    expect(openReqs.requests[0]).toMatchObject({
      requestId: 'req-live-caller',
      waitState: 'open',
    });
    expect(openReqs.requests[0]!.nextAction).toBeUndefined();

    // Wait well past the 120ms reminder delay: owner channel stays completely silent.
    await new Promise((r) => setTimeout(r, 280));
    expect(chatChannel.sent).toHaveLength(0);
    expect((await observer.deliveriesList({ sessionKey })).deliveries).toHaveLength(0);

    // `aio rules test` explains why nothing was delivered for both `request` and `failed`.
    const reqSim = await observer.rulesTest({
      event: 'request',
      sessionKey,
      requestKind: 'tool_approval',
      riskLevel: 'medium',
    });
    expect(reqSim.matched.map((m) => m.ruleId)).toContain('owner-requests');
    expect(reqSim.plan.inbox).toBe(false);
    expect(reqSim.plan.steps).toEqual([]);
    expect(reqSim.plan.skipped.some((s) => s.code === 'caller_waiting')).toBe(true);
    expect(reqSim.notes?.some((n) => n.includes('callerWaiting=true'))).toBe(true);

    const failSim = await observer.rulesTest({ event: 'failed', sessionKey });
    expect(failSim.matched.map((m) => m.ruleId)).toContain('owner-hosted-failed');
    expect(failSim.plan.inbox).toBe(false);
    expect(failSim.plan.steps).toEqual([]);
    expect(failSim.plan.skipped.some((s) => s.code === 'caller_waiting')).toBe(true);
    expect(failSim.notes?.some((n) => n.includes('callerWaiting=true'))).toBe(true);

    // Fail the turn while the blocking caller is still connected (simulates force-close):
    // caller gets `turn.completed (failed)`; owner inbox and channel stay completely silent!
    const gotFailure = (async () => {
      for await (const ev of sub) {
        if (ev.body.t === 'turn.completed') return ev.body.status;
      }
      return undefined;
    })();
    failTurn();
    expect(await gotFailure).toBe('failed');

    await new Promise((r) => setTimeout(r, 150));
    expect(chatChannel.sent).toHaveLength(0);
    const notices = await observer.noticesRead({ all: true });
    expect(notices.notices.filter((n) => n.child === sessionKey)).toHaveLength(0);

    await sub.close();
    caller.close();
    observer.close();
  });

  it('keeps normal owner delivery for detached sessions and resumes owner rules when a waiting caller disconnects', async () => {
    const chatChannel = new FakeChannel('chat-channel', CARD_CAPS);
    const failBySession = new Map<string, () => void>();

    const script: FakeTurnScript = async (t) => {
      const reqId = `req-${t.turnId}`;
      t.emit({
        t: 'request.opened',
        requestId: reqId,
        kind: 'tool_approval',
        title: 'Run guarded command',
        risk: { writes: true, elevated: false },
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      });
      await new Promise<void>((resolve, reject) => {
        failBySession.set(reqId, () => reject(new Error('closed')));
        t.signal.addEventListener('abort', () => resolve(), { once: true });
        void t.waitDecision(reqId).then(() => resolve(), () => resolve());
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
            on: ['request'],
            steps: [
              { after: '0s', target: { kind: 'inbox' }, standing: 'answer' },
              {
                after: '120ms',
                target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-owner' },
                standing: 'answer',
              },
            ],
          },
          {
            id: 'owner-hosted-failed',
            on: ['failed'],
            when: { origin: ['hosted'] },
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

    const observer = await w.client();

    // Case A: Detached session (no `callerWaits`): owner reminder + failure notice fire normally.
    const detached = await observer.createSession({
      agent: 'worker-agent',
      input: { content: [{ type: 'text', text: 'detached run' }] },
    });
    await until(() => w.gw.hub.snapshot(detached.sessionKey).pendingRequests.length === 1, 3000);
    const detachedReqId = w.gw.hub.snapshot(detached.sessionKey).pendingRequests[0]!.requestId;
    await until(() => chatChannel.sent.some((m) => m.msg.text.includes('Run guarded command')), 3000);

    const beforeFailSent = chatChannel.sent.length;
    failBySession.get(detachedReqId)!();
    await until(() => chatChannel.sent.length > beforeFailSent, 3000);
    const detachedNotices = await observer.noticesRead({ all: true });
    expect(detachedNotices.notices.some((n) => n.child === detached.sessionKey && n.block.event === 'notice' && n.block.code === 'turn.failed')).toBe(true);

    // Case B: Blocking caller disconnects while request is still open -> re-arms owner reminder immediately,
    // and subsequent turn failure notifies owner inbox + channel as usual.
    const sentAfterDetached = chatChannel.sent.length;
    const caller = await w.client();
    const live = await caller.createSession({
      agent: 'worker-agent',
      input: { content: [{ type: 'text', text: 'live then gone' }] },
      callerWaits: true,
    });
    await until(() => w.gw.hub.snapshot(live.sessionKey).pendingRequests.length === 1, 3000);
    const liveReqId = w.gw.hub.snapshot(live.sessionKey).pendingRequests[0]!.requestId;

    // Still connected past 120ms -> quiet
    await new Promise((r) => setTimeout(r, 220));
    expect(chatChannel.sent).toHaveLength(sentAfterDetached);

    // Caller drops connection -> pending request immediately re-arms and fires overdue reminder!
    caller.close();
    await until(() => chatChannel.sent.length > sentAfterDetached, 3000);
    expect(chatChannel.sent[chatChannel.sent.length - 1]!.msg.text).toContain('Run guarded command');

    // `rules.test` no longer reports `caller_waiting` once the caller is gone.
    const afterGoneSim = await observer.rulesTest({ event: 'failed', sessionKey: live.sessionKey });
    expect(afterGoneSim.plan.inbox).toBe(true);
    expect(afterGoneSim.plan.channelSteps).toHaveLength(1);
    expect(afterGoneSim.plan.skipped.some((s) => s.code === 'caller_waiting')).toBe(false);

    // Subsequent failure now notifies owner inbox & channel.
    const sentBeforeLiveFail = chatChannel.sent.length;
    failBySession.get(liveReqId)!();
    await until(() => chatChannel.sent.length > sentBeforeLiveFail, 3000);
    const allNotices = await observer.noticesRead({ all: true });
    expect(allNotices.notices.some((n) => n.child === live.sessionKey && n.block.event === 'notice' && n.block.code === 'turn.failed')).toBe(true);

    observer.close();
  });

  it('suppresses owner rules for blocking subscribe(callerWaits) on an existing session and resumes on unsubscribe', async () => {
    const chatChannel = new FakeChannel('chat-channel', CARD_CAPS);
    const script: FakeTurnScript = async (t) => {
      t.emit({
        t: 'request.opened',
        requestId: 'req-input-wait',
        kind: 'tool_approval',
        title: 'Confirm file edit',
        risk: { writes: true, elevated: false },
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      });
      await new Promise<void>((resolve) => {
        t.signal.addEventListener('abort', () => resolve(), { once: true });
        void t.waitDecision('req-input-wait').then(() => resolve(), () => resolve());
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
            on: ['request'],
            steps: [
              { after: '0s', target: { kind: 'inbox' }, standing: 'answer' },
              {
                after: '120ms',
                target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-owner' },
                standing: 'answer',
              },
            ],
          },
        ],
      },
    });

    const caller = await w.client();
    const sessionKey = 'worker:existing-1';
    const sub = await caller.subscribe({ sessionKey, tier: 'card', fromSeq: 0, callerWaits: true });
    await caller.input(sessionKey, 'edit file');

    await until(() => w.gw.hub.snapshot(sessionKey).pendingRequests.length === 1, 3000);
    await new Promise((r) => setTimeout(r, 240));
    expect(chatChannel.sent).toHaveLength(0);

    // Explicit `unsubscribe` (e.g. `aio input --wait --timeout` expiring) releases caller wait and re-arms owner rules.
    await sub.close();
    await until(() => chatChannel.sent.some((m) => m.msg.text.includes('Confirm file edit')), 3000);

    caller.close();
  });

  it('does not auto-deny headless default-policy question requests while callerWaits is active, supports --no-caller-waiting simulation, and releases on non-waiting re-subscribe', async () => {
    const chatChannel = new FakeChannel('chat-channel', CARD_CAPS);
    let gotDecision: unknown;

    const script: FakeTurnScript = async (t) => {
      t.emit({
        t: 'request.opened',
        requestId: 'req-headless-q',
        kind: 'question',
        title: 'Which environment should I target?',
        questions: [
          {
            id: 'env',
            text: 'Which environment should I target?',
            options: [{ label: 'staging' }, { label: 'dev' }],
          },
        ],
        allowedDecisions: ['answer', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      });
      gotDecision = await t.waitDecision('req-headless-q');
    };

    // No `policy.resolve` override: exercises real `defaultPolicy` + `FeedDeliverer.resolveStep` + `allowsHeadlessUpgrade`.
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
            id: 'owner-requests',
            on: ['request'],
            steps: [
              { after: '0s', target: { kind: 'inbox' }, standing: 'answer' },
              {
                after: '120ms',
                target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-owner' },
                standing: 'answer',
              },
            ],
          },
          {
            id: 'owner-hosted-failed',
            on: ['failed'],
            when: { origin: ['hosted'] },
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

    const caller = await w.client();
    const observer = await w.client();

    const created = await caller.createSession({
      agent: 'worker-agent',
      input: { content: [{ type: 'text', text: 'ask a question' }] },
      callerWaits: true,
    });
    const sessionKey = created.sessionKey;
    const sub = await caller.subscribe({ sessionKey, tier: 'card', fromSeq: 0, callerWaits: true });

    // Question opens (NOT auto-denied!) and remains open while owner channel stays silent past 120ms.
    await until(() => w.gw.hub.snapshot(sessionKey).pendingRequests.length === 1, 3000);
    await new Promise((r) => setTimeout(r, 240));
    expect(w.gw.hub.snapshot(sessionKey).pendingRequests).toHaveLength(1);
    expect(chatChannel.sent).toHaveLength(0);

    // `callerWaiting: false` (`--no-caller-waiting`) simulates post-disconnect owner delivery.
    const simAfterDisconnect = await observer.rulesTest({ event: 'failed', sessionKey, callerWaiting: false });
    expect(simAfterDisconnect.plan.inbox).toBe(true);
    expect(simAfterDisconnect.plan.channelSteps).toHaveLength(1);
    expect(simAfterDisconnect.plan.skipped.some((s) => s.code === 'caller_waiting')).toBe(false);

    // Re-subscribing on the same connection WITHOUT `callerWaits: true` releases caller wait and arms owner reminder.
    await caller.subscribe({ sessionKey, tier: 'card', fromSeq: 0 });
    await until(() => chatChannel.sent.some((m) => m.msg.text.includes('Which environment should I target?')), 3000);

    // Answer the question and verify the turn completes with the answer.
    await observer.command({
      type: 'resolve',
      sessionKey,
      requestId: 'req-headless-q',
      decision: { kind: 'answer', answers: { env: 'staging' } },
    });
    await until(() => gotDecision !== undefined, 3000);
    expect(gotDecision).toEqual({ kind: 'answer', answers: { env: 'staging' } });

    await sub.close();
    caller.close();
    observer.close();
  });
});
