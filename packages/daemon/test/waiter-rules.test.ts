import { describe, expect, it } from 'vitest';
import type {
  ChannelCaps,
  MachinesAnswer,
  ModuleManifest,
  PlacementMachine,
  RulesAddResult,
  RulesListResult,
  RulesTestResult,
} from '@agents-io/protocol';
import { FakeChannel, defaultChannelCaps, type FakeTurnScript } from '@agents-io/testkit';
import { coreRegistries, EMBEDDED_HARNESS, ModuleRegistry } from '@agents-io/kernel';
import { cli } from './cli-helpers.js';
import { cleanups, daemon, until } from './helpers.js';

const CARD_CAPS: ChannelCaps = {
  ...defaultChannelCaps,
  edit: true,
  buttons: true,
  approvals: 'buttons',
  defaultTier: 'card',
};

describe('Waiter-aware IO rules (when.hasWaiter) and machines capacity CLI', () => {
  it('when.hasWaiter: false suppresses failed-turn paging while a non-owner waiter is live, still matches without a waiter or when only the owner waits, and aio rules test shows the difference #IR-1', async () => {
    const chatChannel = new FakeChannel('chat-channel', CARD_CAPS);
    const failByPrompt = new Map<string, () => void>();

    const script: FakeTurnScript = async (t) => {
      const firstBlock = t.inputs[0]?.content[0];
      const prompt = firstBlock && firstBlock.type === 'text' ? firstBlock.text : t.turnId;
      await new Promise<void>((resolve, reject) => {
        failByPrompt.set(prompt, () => reject(new Error('worker turn failed')));
        t.signal.addEventListener('abort', () => resolve(), { once: true });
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
        agents: {
          'worker-agent': { harness: EMBEDDED_HARNESS },
          'coord-agent': { harness: EMBEDDED_HARNESS },
        },
        defaultAgent: 'worker-agent',
        rules: [
          {
            id: 'owner-hosted-failed',
            label: 'Failures with no non-owner waiter',
            on: ['failed'],
            when: { hasWaiter: false },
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

    const owner = await w.client();
    cleanups.push(() => owner.close());

    // Create a coordinator session to act as a non-owner agent waiter.
    const coord = await owner.createSession({ agent: 'coord-agent' });

    // 1. CLI dry-run (`aio rules test`) shows the exact difference between --no-waiter and --has-waiter.
    const dryNoWaiter = await cli([
      '--socket',
      w.config.socketPath,
      'rules',
      'test',
      '--event',
      'failed',
      '--no-waiter',
      '--json',
    ]);
    expect(dryNoWaiter.code).toBe(0);
    const parsedNoWaiter = JSON.parse(dryNoWaiter.out) as RulesTestResult;
    expect(parsedNoWaiter.matched.map((m) => m.ruleId)).toContain('owner-hosted-failed');
    expect(parsedNoWaiter.plan.inbox).toBe(true);
    expect(parsedNoWaiter.plan.channelSteps.map((s) => s.ruleId)).toEqual(['owner-hosted-failed']);

    const dryHasWaiter = await cli([
      '--socket',
      w.config.socketPath,
      'rules',
      'test',
      '--event',
      'failed',
      '--has-waiter',
      '--json',
    ]);
    expect(dryHasWaiter.code).toBe(0);
    const parsedHasWaiter = JSON.parse(dryHasWaiter.out) as RulesTestResult;
    expect(parsedHasWaiter.matched.map((m) => m.ruleId)).not.toContain('owner-hosted-failed');
    expect(parsedHasWaiter.plan.channelSteps).toEqual([]);

    // 2. Non-owner agent waiter (`wait.add` with `{ session: coord.sessionKey }` listening for `finished` only,
    //    so Gateway's WaitDispatcher turn-dedup does not short-circuit): failed turn must NOT match `owner-hosted-failed`
    //    and must NOT page the owner's inbox or chat channel.
    const waited = await owner.createSession({
      agent: 'worker-agent',
      input: { content: [{ type: 'text', text: 'do delegated work' }] },
    });
    await until(() => failByPrompt.has('do delegated work'), 3000);
    await owner.waitAdd({
      child: { sessionKey: waited.sessionKey },
      waiter: { session: coord.sessionKey },
      until: 'end',
      events: ['finished'],
    });

    const liveWithAgentWaiter = await cli([
      '--socket',
      w.config.socketPath,
      'rules',
      'test',
      '--event',
      'failed',
      '--session',
      waited.sessionKey,
      '--json',
    ]);
    expect(liveWithAgentWaiter.code).toBe(0);
    const parsedAgentWaiter = JSON.parse(liveWithAgentWaiter.out) as RulesTestResult;
    expect(parsedAgentWaiter.notes?.some((n) => n.includes('hasWaiter=true'))).toBe(true);
    expect(parsedAgentWaiter.matched.map((m) => m.ruleId)).not.toContain('owner-hosted-failed');
    expect(parsedAgentWaiter.plan.inbox).toBe(false);
    expect(parsedAgentWaiter.plan.channelSteps).toEqual([]);

    failByPrompt.get('do delegated work')!();
    await new Promise((r) => setTimeout(r, 150));
    expect(chatChannel.sent).toHaveLength(0);
    const noticesAfterWaited = await owner.noticesRead({ all: true });
    expect(noticesAfterWaited.notices.filter((n) => n.child === waited.sessionKey)).toHaveLength(0);

    // 3. Owner's own waiting (`wait.add` by owner principal) does NOT count as "someone else":
    //    `watched=true`, `hasWaiter=false`, so `owner-hosted-failed` still matches and fires!
    const ownerWatched = await owner.createSession({
      agent: 'worker-agent',
      input: { content: [{ type: 'text', text: 'owner-watched work' }] },
    });
    await until(() => failByPrompt.has('owner-watched work'), 3000);
    await owner.waitAdd({
      child: { sessionKey: ownerWatched.sessionKey },
      waiter: { person: 'local:me', route: 'none' },
      until: 'end',
      events: ['finished'],
    });

    const liveWithOwnerWait = await cli([
      '--socket',
      w.config.socketPath,
      'rules',
      'test',
      '--event',
      'failed',
      '--session',
      ownerWatched.sessionKey,
      '--json',
    ]);
    expect(liveWithOwnerWait.code).toBe(0);
    const parsedOwnerWait = JSON.parse(liveWithOwnerWait.out) as RulesTestResult;
    expect(parsedOwnerWait.notes?.some((n) => n.includes('watched=true'))).toBe(true);
    expect(parsedOwnerWait.notes?.some((n) => n.includes('hasWaiter=false'))).toBe(true);
    expect(parsedOwnerWait.matched.map((m) => m.ruleId)).toContain('owner-hosted-failed');
    expect(parsedOwnerWait.plan.inbox).toBe(true);
    expect(parsedOwnerWait.plan.channelSteps.map((s) => s.ruleId)).toEqual(['owner-hosted-failed']);

    failByPrompt.get('owner-watched work')!();
    await until(() => chatChannel.sent.length >= 1, 3000);
    const noticesAfterOwnerWait = await owner.noticesRead({ all: true });
    expect(noticesAfterOwnerWait.notices.some((n) => n.child === ownerWatched.sessionKey)).toBe(true);

    // 4. Without any waiter: matches and fires as before.
    const sentBeforeUnwaited = chatChannel.sent.length;
    const unwaited = await owner.createSession({
      agent: 'worker-agent',
      input: { content: [{ type: 'text', text: 'unwaited work' }] },
    });
    await until(() => failByPrompt.has('unwaited work'), 3000);
    failByPrompt.get('unwaited work')!();
    await until(() => chatChannel.sent.length > sentBeforeUnwaited, 3000);
    const noticesAfterUnwaited = await owner.noticesRead({ all: true });
    expect(noticesAfterUnwaited.notices.some((n) => n.child === unwaited.sessionKey)).toBe(true);

    // 5. Non-owner live blocking caller (host connection with `callerWaits: true`):
    //    `hasNonOwnerWaiter` is true, and `owner-hosted-failed` does NOT match.
    const hostClient = await w.host({ name: 'test-scheduler' });
    cleanups.push(() => hostClient.close());
    const callerSession = await hostClient.createSession({
      agent: 'worker-agent',
      input: { content: [{ type: 'text', text: 'caller-waited work' }] },
      callerWaits: true,
    });
    await until(() => failByPrompt.has('caller-waited work'), 3000);
    expect(w.gw.hasNonOwnerWaiter(callerSession.sessionKey)).toBe(true);
    const simCaller = await owner.rulesTest({
      event: 'failed',
      sessionKey: callerSession.sessionKey,
      callerWaiting: false,
    });
    expect(simCaller.notes?.some((n) => n.includes('hasWaiter=true'))).toBe(true);
    expect(simCaller.matched.map((m) => m.ruleId)).not.toContain('owner-hosted-failed');
    hostClient.close();
    await until(() => !w.gw.hasNonOwnerWaiter(callerSession.sessionKey), 3000);

    // 6. CLI `aio rules add --no-waiter` and `aio rules list` round-trip `when.hasWaiter`.
    const added = await cli([
      '--socket',
      w.config.socketPath,
      'rules',
      'add',
      '--id',
      'rt-no-waiter',
      '--on',
      'failed',
      '--no-waiter',
      '--inbox',
      '--json',
    ]);
    expect(added.code).toBe(0);
    const addedJson = JSON.parse(added.out) as RulesAddResult;
    expect(addedJson.rule.when).toEqual({ hasWaiter: false });
    // There is no origin option, neither to add nor to test: rules match hosted and followed sessions alike (decision 68).
    await expect(
      cli(['--socket', w.config.socketPath, 'rules', 'add', '--on', 'failed', '--origin', 'hosted', '--inbox']),
    ).rejects.toThrow(/Unknown option '--origin'/);
    await expect(
      cli(['--socket', w.config.socketPath, 'rules', 'test', '--event', 'failed', '--origin', 'observed', '--json']),
    ).rejects.toThrow(/Unknown option '--origin'/);

    const listedText = await cli(['--socket', w.config.socketPath, 'rules', 'list']);
    expect(listedText.code).toBe(0);
    expect(listedText.out).toContain('hasWaiter=false');
    const listedJson = await cli(['--socket', w.config.socketPath, 'rules', 'list', '--json']);
    expect(listedJson.code).toBe(0);
    expect((JSON.parse(listedJson.out) as RulesListResult).rules.find((r) => r.id === 'rt-no-waiter')?.when).toEqual({
      hasWaiter: false,
    });
  });

  it('aio machines --json and aio executor list --json carry per-executor limits and activeHarnesses and leave them absent when unreported #PL-1', async () => {
    const mockMachines: PlacementMachine[] = [
      {
        name: 'box-a',
        machineId: 'm_aaaaaaaaaaaaaaaaaaaa',
        self: false,
        hostname: 'box-a.example',
        state: 'ready',
        kinds: ['claude-code'],
        defaultCwd: '~/work',
        limits: { maxConcurrentHarnesses: 4 },
        activeHarnesses: 2,
      },
      {
        name: 'box-old',
        machineId: 'm_bbbbbbbbbbbbbbbbbbbb',
        self: false,
        hostname: 'box-old.example',
        state: 'ready',
        kinds: ['codex'],
        defaultCwd: '~/work',
      },
    ];
    const provider: ModuleManifest = {
      id: 'places',
      kind: 'feature',
      setup: () => ({
        placement: {
          machines: () => mockMachines,
        },
      }),
    };

    const w = await daemon({
      moduleRegistry: new ModuleRegistry([provider]),
    });

    const mRes = await cli(['--socket', w.config.socketPath, 'machines', '--json']);
    expect(mRes.code).toBe(0);
    const mJson = JSON.parse(mRes.out) as MachinesAnswer;
    const boxA = mJson.machines.find((m) => m.name === 'box-a')!;
    const boxOld = mJson.machines.find((m) => m.name === 'box-old')!;
    expect(boxA.limits).toEqual({ maxConcurrentHarnesses: 4 });
    expect(boxA.activeHarnesses).toBe(2);
    expect(boxOld).not.toHaveProperty('limits');
    expect(boxOld).not.toHaveProperty('activeHarnesses');

    // `aio executor list --json` returns the exact same `machines` payload.
    const eRes = await cli(['--socket', w.config.socketPath, 'executor', 'list', '--json']);
    expect(eRes.code).toBe(0);
    const eJson = JSON.parse(eRes.out) as MachinesAnswer;
    expect(eJson.machines.find((m) => m.name === 'box-a')).toMatchObject({
      limits: { maxConcurrentHarnesses: 4 },
      activeHarnesses: 2,
    });
    expect(eJson.machines.find((m) => m.name === 'box-old')).not.toHaveProperty('limits');
    expect(eJson.machines.find((m) => m.name === 'box-old')).not.toHaveProperty('activeHarnesses');

    // Text output includes capacity when reported and omits it when unreported.
    const mText = await cli(['--socket', w.config.socketPath, 'machines']);
    expect(mText.code).toBe(0);
    expect(mText.out).toContain('harnesses 2/4');
  });
});
