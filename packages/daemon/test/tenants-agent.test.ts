import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import type { ChannelCaps, HarnessAdapter, ResolvedBy } from '@agents-io/protocol';
import { formatTimeLimit } from '@agents-io/protocol';
import { questionActionId } from '@agents-io/session';
import {
  LocalClient,
  readTokenFile,
  tokenPath,
  type GatewayOptions,
} from '@agents-io/kernel';
import { FakeChannel, FakeHarness, defaultChannelCaps, type FakeTurnApi, type FakeTurnScript } from '@agents-io/testkit';
import { Gateway, resolveConfig } from '../src/defaults.js';
import { Tenants } from '../src/tenants.js';
import { cleanups, daemon, tmp } from './helpers.js';

const textOf = (t: FakeTurnApi): string =>
  t.inputs
    .flatMap((i) => i.content)
    .map((c) => (c.type === 'text' ? c.text : ''))
    .join(' ');

const REMOTE = { main: { use: 'remote', machine: 'laptop', target: 'claude-code' } };
const write = (path: string, v: unknown) =>
  writeFileSync(path, typeof v === 'string' ? v : JSON.stringify(v, null, 2) + '\n', { mode: 0o600 });

const CARD_CAPS: ChannelCaps = {
  ...defaultChannelCaps,
  edit: true,
  buttons: true,
  approvals: 'buttons',
  defaultTier: 'card',
};

const asyncUntil = async <T>(fn: () => Promise<T | undefined | false>, ms = 5_000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

async function moduleCall<T = unknown>(socketPath: string, mod: string, hello: Record<string, unknown>): Promise<T> {
  const c = await LocalClient.connect(socketPath);
  try {
    const r = await c.exchange({ type: 'module.connect', module: mod, hello });
    if (!r.ok) throw new Error(r.error?.message ?? r.error?.code ?? 'module error');
    return r.value as T;
  } finally {
    c.close();
  }
}

const TYPEBOX_URL = pathToFileURL(createRequire(import.meta.url).resolve('@sinclair/typebox')).href;

interface InjectedChannelHandle {
  sent: Array<{ route: { channel: string; account?: string; conversationId: string }; text: string; actions?: Array<{ id: string; label: string }> }>;
  inject(p: {
    id: string;
    sender: { channelUserId: string; displayName?: string; evidence: string };
    conversation: { id: string; kind: 'dm' | 'group' };
    text?: string;
    content?: Array<Record<string, unknown>>;
    admission?: 'dispatch' | 'context';
  }): Promise<unknown>;
}

function writeTenantFakeChannel(dir: string, fileName: string, typeName: string): string {
  const file = join(dir, fileName);
  const storeKey = `ta_${typeName}_${Math.random().toString(36).slice(2, 8)}`;
  const code = `
import { Type } from ${JSON.stringify(TYPEBOX_URL)};

const store = ((globalThis.__taChannels ??= {})[${JSON.stringify(storeKey)}] ??= {});

export const createChannel = {
  type: ${JSON.stringify(typeName)},
  platformAccount: (e) => e.account ?? 'default',
  entry: {
    id: Type.Optional(Type.String()),
  },
  resolve(c) {
    return { account: c.account ?? 'default' };
  },
  create(entry) {
    const key = entry.account ?? 'default';
    const sent = [];
    const adapter = {
      id: ${JSON.stringify(typeName)},
      caps: () => ({
        text: { maxChars: 4000, markdown: 'basic' },
        edit: true,
        buttons: true,
        media: { in: ['image', 'file'], out: ['image', 'file'] },
        voiceOut: 'none',
        threads: true,
        approvals: 'buttons',
        defaultTier: 'card',
        evidence: ['platform_signed'],
        declaresSender: true,
      }),
      async start(ctx) {
        store[key] = {
          sent,
          inject: (p) => ctx.emit({
            v: 1,
            id: p.id,
            channel: ${JSON.stringify(typeName)},
            account: ctx.account,
            conversation: p.conversation,
            sender: p.sender,
            content: p.content ?? [{ type: 'text', text: p.text ?? '' }],
            ...(p.admission ? { admission: p.admission } : {}),
            replyRoute: { channel: ${JSON.stringify(typeName)}, account: ctx.account, conversationId: p.conversation.id },
          }),
        };
        await new Promise((resolve) => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
      },
      async send(target, msg) {
        sent.push({ route: target, text: msg?.text ?? '', ...(msg?.actions ? { actions: msg.actions } : {}) });
        return { messageId: 'm_' + Date.now() };
      },
    };
    return { adapter, close: async () => { delete store[key]; } };
  },
};
`;
  writeFileSync(file, code, 'utf8');
  return storeKey;
}

describe('Agent tenant (policy.agentOwner) & TN-7 / RQ-6 / ID-7 / ID-10', () => {
  it('refuses policy.agentOwner: true when no human owner exists in policy.owners or identities #TN-7 #RQ-6', async () => {
    expect(() =>
      resolveConfig(
        {
          dataDir: '.',
          harnesses: REMOTE,
          policy: { agentOwner: true, owners: [] },
        },
        { env: {}, baseDir: '/tmp/t1', tenant: { name: 'agent1', local: false } },
      ),
    ).toThrow(/policy\.agentOwner.*owner/i);

    expect(() =>
      resolveConfig(
        {
          dataDir: '.',
          harnesses: REMOTE,
          policy: { agentOwner: true },
          identities: [{ channel: 'fake', channelUserId: 'bob', principal: 'fake:bob', labels: ['member'] }],
        },
        { env: {}, baseDir: '/tmp/t1', tenant: { name: 'agent1', local: false } },
      ),
    ).toThrow(/policy\.agentOwner.*owner/i);

    // Inside Tenants supervisor: tenant with agentOwner: true and zero human owners fails isolated (TN-4).
    const dir = tmp('aio-ta-refuse-');
    const configPath = join(dir, 'aio.config.json');
    write(configPath, { dataDir: dir, harnesses: REMOTE, tenants: {} });
    write(join(dir, '.env.live'), '');
    mkdirSync(join(dir, 'tenants', 'bad-agent'), { recursive: true, mode: 0o700 });
    write(join(dir, 'tenants', 'bad-agent', 'aio.config.json'), {
      dataDir: '.',
      harnesses: REMOTE,
      policy: { agentOwner: true, owners: [] },
    });
    write(join(dir, 'tenants', 'bad-agent', '.env.live'), '');

    const tenants = new Tenants({
      configPath,
      print: () => undefined,
      start: (g: GatewayOptions) => Gateway.start({ ...g, harness: new FakeHarness() as HarnessAdapter }),
    });
    const hostCfg = resolveConfig({ dataDir: dir, harnesses: REMOTE, tenants: {} }, { env: {} });
    const gw = await Gateway.start({
      config: hostCfg,
      harness: new FakeHarness() as HarnessAdapter,
      claimAccounts: tenants.claimFor(''),
      tenantFrames: tenants,
      logger: () => undefined,
    });
    cleanups.push(async () => {
      await Promise.all([tenants.stopAll(), gw.stop()]);
    });
    await tenants.attach(gw);
    const view = tenants.list().find((t) => t.name === 'bad-agent');
    expect(view?.state).toBe('failed');
    expect(view?.reason).toMatch(/agentOwner/i);
  });

  it('accepts human owner declared solely in identities[] and preserves restricted plan + routes: [] on non-owner turns #TN-7 #RQ-6 #ID-7', async () => {
    const chan = new FakeChannel('fake', CARD_CAPS);
    let capturedAskDecision: unknown;
    const script: FakeTurnScript = async (t) => {
      const txt = textOf(t);
      if (txt.includes('ask-tool')) {
        t.emit({
          t: 'request.opened',
          requestId: 'req-non-owner-1',
          kind: 'tool_approval',
          title: 'Run safe helper',
          risk: { writes: false },
          allowedDecisions: ['allow_once', 'deny'],
          allowAlways: false,
          defaultDeny: true,
        });
        capturedAskDecision = await t.waitDecision('req-non-owner-1');
        t.emit({ t: 'text.snapshot', text: 'done', final: true }, { audience: 'answer' });
        return;
      }
      if (txt.includes('ask-q')) {
        t.emit({
          t: 'request.opened',
          requestId: 'req-non-owner-q',
          kind: 'question',
          title: 'Clarify',
          risk: {},
          allowedDecisions: ['answer'],
          allowAlways: false,
          defaultDeny: false,
          questions: [{ id: 'q1', text: 'Color?' }],
        });
        capturedAskDecision = await t.waitDecision('req-non-owner-q');
        t.emit({ t: 'text.snapshot', text: 'done-q', final: true }, { audience: 'answer' });
        return;
      }
      t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
    };

    const w = await daemon({
      script,
      chat: chan,
      raw: {
        agents: { worker: { harness: 'claude-code' } },
        defaultAgent: 'worker',
        policy: {
          agentOwner: true,
        },
        identities: [
          {
            channel: 'fake',
            channelUserId: 'alice-uid',
            principal: 'person:alice',
            labels: ['owner'],
          },
        ],
        bindings: [
          {
            id: 'all-dm',
            match: { channel: 'fake', conversationKind: 'dm' },
            on: 'dispatch',
            agent: 'worker',
            session: { kind: 'fixed', key: 'ext:chat' },
          },
        ],
        rules: [
          {
            id: 'owner-dm',
            on: ['request'],
            steps: [{ after: '0s', target: { kind: 'channel', channel: 'fake', conversationId: 'alice-dm' }, standing: 'answer' }],
          },
        ],
      },
    });

    // External non-owner sends message on ext-chat -> turn MUST stay restricted,
    // and zero approval cards may appear on ext-chat (routes: []).
    const injRes = await chan.inject({
      id: 'ext-1',
      sender: { channelUserId: 'stranger-9', displayName: 'Stranger', evidence: 'platform_signed' },
      conversation: { id: 'ext-chat', kind: 'dm' },
      text: 'ask-tool',
    });
    expect(injRes).toMatchObject({ accepted: true });

    const c = await w.client();
    await asyncUntil(async () => {
      const deliveries = (await c.deliveriesList()).deliveries;
      return deliveries.some((d) => d.requestId === 'req-non-owner-1' && d.conversationId === 'alice-dm');
    });

    // Check turn.started profile is 'restricted' (never 'bypass') and request.opened resolver has routes: []
    const events = w.gw.hub.log.read('ext:chat', 0);
    const turnStarted = events.find((e) => e.body.t === 'turn.started');
    expect(turnStarted?.body.t === 'turn.started' && turnStarted.body.run.profile).toBe('restricted');
    const reqOpened = events.find((e) => e.body.t === 'request.opened');
    expect(reqOpened?.body.t === 'request.opened' && reqOpened.body.resolver).toEqual({
      kind: 'human',
      principals: expect.arrayContaining(['person:alice']),
      routes: [],
    });

    // Verify ext-chat received ZERO approval cards/actions or ask text (only alice-dm received the approval card).
    const approvalActions = (m: { actions?: Array<{ id: string }> }) =>
      (m.actions ?? []).filter((a) => !a.id.startsWith('turn:'));
    const hasApprovalAsk = (m: { text: string; sections?: Array<{ text: string }> }) =>
      m.text.includes('Approval needed:') ||
      m.text.includes('Answer needed:') ||
      (m.sections ?? []).some((sec) => sec.text.includes('Approval needed:') || sec.text.includes('Answer needed:'));
    const extCards = chan.sent.filter((s) => s.route.conversationId === 'ext-chat');
    for (const sent of extCards) {
      expect(approvalActions(sent.msg)).toHaveLength(0);
      expect(hasApprovalAsk(sent.msg)).toBe(false);
      for (const ed of sent.edits) {
        expect(approvalActions(ed)).toHaveLength(0);
        expect(hasApprovalAsk(ed)).toBe(false);
      }
    }
    expect(chan.sent.some((s) => s.route.conversationId === 'alice-dm' && approvalActions(s.msg).length > 0)).toBe(true);

    // Owner (person:alice from identities[]) answers on alice-dm
    await c.command({
      type: 'resolve',
      sessionKey: 'ext:chat',
      requestId: 'req-non-owner-1',
      decision: { kind: 'allow_once' },
    });
    await asyncUntil(async () => Boolean(capturedAskDecision));
    expect(capturedAskDecision).toEqual({ kind: 'allow_once' });
  });

  it('black-hole guard denies non-owner requests and emits startup warning when no active owner reach path exists #TN-7', async () => {
    const warnings: string[] = [];
    const chan = new FakeChannel('fake', CARD_CAPS);
    const decisions: Array<{ id: string; d: unknown }> = [];
    const script: FakeTurnScript = async (t) => {
      const txt = textOf(t);
      if (txt.includes('approval')) {
        t.emit({
          t: 'request.opened',
          requestId: 'req-bh-1',
          kind: 'tool_approval',
          title: 'Blocked tool',
          risk: { writes: false },
          allowedDecisions: ['allow_once', 'deny'],
          allowAlways: false,
          defaultDeny: true,
        });
        decisions.push({ id: 'req-bh-1', d: await t.waitDecision('req-bh-1') });
      } else if (txt.includes('question')) {
        t.emit({
          t: 'request.opened',
          requestId: 'req-bh-2',
          kind: 'question',
          title: 'Blocked q',
          risk: {},
          allowedDecisions: ['answer'],
          allowAlways: false,
          defaultDeny: false,
          questions: [{ id: 'q1', text: 'Why?' }],
        });
        decisions.push({ id: 'req-bh-2', d: await t.waitDecision('req-bh-2') });
      }
      t.emit({ t: 'text.snapshot', text: 'done', final: true }, { audience: 'answer' });
    };

    const dir = tmp('aio-ta-bh-');
    const cfg = resolveConfig(
      {
        dataDir: dir,
        agents: { worker: { harness: 'claude-code' } },
        defaultAgent: 'worker',
        policy: { owners: ['fake:alice'], agentOwner: true },
        local: { principal: 'fake:alice' },
        bindings: [{ id: 'all-dm', match: { channel: 'fake', conversationKind: 'dm' }, on: 'dispatch', agent: 'worker', session: { kind: 'fixed', key: 'ext:bh' } }],
      },
      { env: {} },
    );
    const gw = await Gateway.start({
      config: cfg,
      channels: [{ adapter: chan }],
      harness: new FakeHarness(script) as HarnessAdapter,
      logger: (level, msg) => {
        if (level === 'warn') warnings.push(msg);
      },
    });
    cleanups.push(() => gw.stop());

    expect(warnings.some((w) => w.includes('policy.agentOwner') && w.includes('reach'))).toBe(true);

    await chan.inject({
      id: 'bh-1',
      sender: { channelUserId: 'stranger', displayName: 'Stranger', evidence: 'platform_signed' },
      conversation: { id: 'ext-bh', kind: 'dm' },
      text: 'approval',
      admission: 'dispatch',
    });
    await asyncUntil(async () => decisions.some((x) => x.id === 'req-bh-1'));
    expect(decisions.find((x) => x.id === 'req-bh-1')?.d).toMatchObject({ kind: 'deny' });

    await chan.inject({
      id: 'bh-2',
      sender: { channelUserId: 'stranger', displayName: 'Stranger', evidence: 'platform_signed' },
      conversation: { id: 'ext-bh', kind: 'dm' },
      text: 'question',
      admission: 'dispatch',
    });
    await asyncUntil(async () => decisions.some((x) => x.id === 'req-bh-2'));
    expect(decisions.find((x) => x.id === 'req-bh-2')?.d).toMatchObject({ kind: 'deny' });
    expect(chan.sent.filter((s) => s.route.conversationId === 'ext-bh' && s.msg.text.includes('Blocked'))).toHaveLength(0);
  });

  it('evaluates io.rules agent answer on non-owner turn via aio answer while escalating high-risk, permissions, secret, requireHuman, pass-on, timeout, and self-requests to human via THAT tenant channel #TN-1 #TN-7 #RQ-6 #CP-1', async () => {
    const dir = tmp('aio-ta-e2e-');
    const channelFile = join(dir, 'mod-fake.mjs');
    const storeKey = writeTenantFakeChannel(dir, 'mod-fake.mjs', 'tenantfake');
    const configPath = join(dir, 'aio.config.json');
    write(configPath, {
      dataDir: dir,
      harnesses: REMOTE,
      tenants: {
        channelModules: [{ module: channelFile, tenantSafe: true, defaultEvidence: 'caps' }],
      },
    });
    write(join(dir, '.env.live'), '');

    // Tenant 1: agent-t (agentOwner: true)
    mkdirSync(join(dir, 'tenants', 'agent-t'), { recursive: true, mode: 0o700 });
    write(join(dir, 'tenants', 'agent-t', 'aio.config.json'), {
      dataDir: '.',
      harnesses: REMOTE,
      agents: {
        worker: { harness: 'main' },
        triage: { harness: 'main' },
      },
      defaultAgent: 'worker',
      channels: [{ type: 'tenantfake', account: 'acc-agent' }],
      bindings: [
        {
          id: 'all-dm',
          match: { channel: 'tenantfake', conversationKind: 'dm' },
          on: 'dispatch',
          agent: 'worker',
          session: { kind: 'fixed', key: 'ext:user' },
        },
      ],
      policy: {
        owners: ['tenantfake:alice'],
        agentOwner: true,
      },
      rules: [
        {
          id: 'triage-med',
          on: ['request'],
          when: { agents: ['worker', 'triage'], maxRisk: 'medium' },
          steps: [
            { after: '0s', target: { kind: 'agent', sessionKey: 'triage:main' }, standing: 'answer', timeout: '5s' },
          ],
        },
        {
          id: 'human-dm',
          on: ['request'],
          steps: [
            { after: '0s', target: { kind: 'channel', channel: 'tenantfake', account: 'acc-agent', conversationId: 'alice-dm' }, standing: 'answer' },
          ],
        },
      ],
    });
    write(join(dir, 'tenants', 'agent-t', '.env.live'), '');

    // Tenant 2: other-t (completely isolated tenant)
    mkdirSync(join(dir, 'tenants', 'other-t'), { recursive: true, mode: 0o700 });
    write(join(dir, 'tenants', 'other-t', 'aio.config.json'), {
      dataDir: '.',
      harnesses: REMOTE,
      channels: [{ type: 'tenantfake', account: 'acc-other' }],
      policy: { owners: ['tenantfake:bob'] },
    });
    write(join(dir, 'tenants', 'other-t', '.env.live'), '');

    const settledDecisions = new Map<string, unknown>();
    let triagePendingReq: { sessionKey: string; requestId: string } | undefined;
    let timeoutReviewPrompt: string | undefined;

    const script: FakeTurnScript = async (t) => {
      const txt = textOf(t);
      if (txt.includes('IO Rule Agent Review') || txt.includes('Appointed Agent Review')) {
        if (txt.includes('req-low-1')) {
          triagePendingReq = { sessionKey: 'ext:user', requestId: 'req-low-1' };
        } else if (txt.includes('req-passon-1')) {
          triagePendingReq = { sessionKey: 'ext:user', requestId: 'req-passon-1' };
        } else if (txt.includes('req-timeout-1')) {
          timeoutReviewPrompt = txt;
          // Hold the review turn open so the 5s timeout fires instead of escalating via early turn-end.
          await new Promise<void>((resolve) => {
            if (t.signal.aborted) {
              resolve();
              return;
            }
            t.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return;
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1_500);
          t.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
        });
        t.emit({ t: 'text.snapshot', text: 'reviewed', final: true }, { audience: 'answer' });
        return;
      }

      const emitAndWait = async (
        requestId: string,
        body: Partial<{
          kind: 'tool_approval' | 'file_change' | 'question' | 'permissions';
          title: string;
          risk: { writes?: boolean; network?: boolean; elevated?: boolean };
          defaultDeny: boolean;
          requireHuman: true;
          questions: Array<{ id: string; text: string; secret?: boolean }>;
        }>,
      ) => {
        const kind = body.kind ?? 'tool_approval';
        t.emit({
          t: 'request.opened',
          requestId,
          kind,
          title: body.title ?? requestId,
          risk: body.risk ?? { writes: false },
          allowedDecisions: kind === 'question' ? ['answer'] : ['allow_once', 'deny'],
          allowAlways: false,
          defaultDeny: body.defaultDeny ?? false,
          ...(body.requireHuman ? { requireHuman: true } : {}),
          ...(body.questions ? { questions: body.questions } : {}),
        });
        const d = await t.waitDecision(requestId);
        settledDecisions.set(requestId, d);
      };

      if (txt.includes('case:low')) {
        await emitAndWait('req-low-1', { kind: 'tool_approval', title: 'Read docs', risk: { writes: false }, defaultDeny: false });
      } else if (txt.includes('case:passon')) {
        await emitAndWait('req-passon-1', { kind: 'file_change', title: 'Pass on file edit', risk: { writes: true }, defaultDeny: false });
      } else if (txt.includes('case:high')) {
        await emitAndWait('req-high-1', { kind: 'tool_approval', title: 'Drop DB', risk: { writes: true, elevated: true }, defaultDeny: true });
      } else if (txt.includes('case:perms')) {
        await emitAndWait('req-perms-1', { kind: 'permissions', title: 'Grant network', risk: { network: true } });
      } else if (txt.includes('case:secret')) {
        await emitAndWait('req-secret-1', {
          kind: 'question',
          title: 'Secret prompt',
          risk: {},
          questions: [{ id: 's1', text: 'API Key?', secret: true }],
        });
      } else if (txt.includes('case:requireHuman')) {
        await emitAndWait('req-rh-1', {
          kind: 'tool_approval',
          title: 'Use cred',
          risk: { writes: false },
          requireHuman: true,
        });
      } else if (txt.includes('case:self')) {
        await emitAndWait('req-self-1', {
          kind: 'question',
          title: 'Self question',
          risk: {},
          defaultDeny: false,
          questions: [{ id: 'sq1', text: 'Self answer?' }],
        });
      } else if (txt.includes('case:timeout')) {
        await emitAndWait('req-timeout-1', {
          kind: 'tool_approval',
          title: 'Timed out tool',
          risk: { writes: false },
          defaultDeny: false,
        });
      }
      t.emit({ t: 'text.snapshot', text: 'done', final: true }, { audience: 'answer' });
    };

    const tenants = new Tenants({
      configPath,
      print: () => undefined,
      start: (g: GatewayOptions) => Gateway.start({ ...g, harness: new FakeHarness(script) as HarnessAdapter }),
    });
    const hostCfg = resolveConfig({ dataDir: dir, harnesses: REMOTE, tenants: {} }, { env: {} });
    const gw = await Gateway.start({
      config: hostCfg,
      harness: new FakeHarness(script) as HarnessAdapter,
      claimAccounts: tenants.claimFor(''),
      tenantFrames: tenants,
      logger: () => undefined,
    });
    cleanups.push(async () => {
      await Promise.all([tenants.stopAll(), gw.stop()]);
    });
    await tenants.attach(gw);

    expect(tenants.list().find((t) => t.name === 'agent-t')?.reason).toBeUndefined();
    expect(tenants.list().find((t) => t.name === 'other-t')?.reason).toBeUndefined();
    const agentGw = tenants.gateway('agent-t')!;
    const otherGw = tenants.gateway('other-t')!;
    expect(agentGw).toBeDefined();
    expect(otherGw).toBeDefined();

    const taStore = (globalThis as unknown as { __taChannels: Record<string, Record<string, InjectedChannelHandle>> }).__taChannels[storeKey]!;
    const agentChan = taStore['acc-agent']!;
    const otherChan = taStore['acc-other']!;

    const cAgent = await LocalClient.connect(agentGw.config.socketPath);
    cleanups.push(() => cAgent.close());

    const cOther = await LocalClient.connect(otherGw.config.socketPath);
    cleanups.push(() => cOther.close());

    // Initialize triage:main session as local owner and mint a session token for it (simulating aio answer via agent.rpc)
    await cAgent.input('triage:main', 'init', 'queue');
    await asyncUntil(async () => agentGw.hub.log.head('triage:main') > 0);
    const triageToken = agentGw.sessionTokens.mint({
      hostId: 'h_aaaaaaaaaaaaaaaa',
      sessionKey: 'triage:main',
      agent: 'triage',
      machineId: 'm_test1',
      bid: 'bid_triage',
    });

    // Helper: wait for a request to open on a session
    const waitOpened = (sessionKey: string, requestId: string) =>
      asyncUntil(async () => {
        const evs = agentGw.hub.log.read(sessionKey, 0);
        return evs.find((e) => e.body.t === 'request.opened' && e.body.requestId === requestId);
      });

    const rulePlan = agentGw.ioRules.test({
      event: 'request',
      sessionKey: 'ext:user',
      agent: 'worker',
      requestKind: 'tool_approval',
      riskLevel: 'low',
      isOwner: true,
    });
    expect(rulePlan.plan.agentAnswerSteps, JSON.stringify(rulePlan.plan.skipped)).toHaveLength(1);

    // 1. Low-risk non-owner turn -> routed to triage:main via io.rules -> settled via command { type: 'resolve' } (aio answer)
    await agentChan.inject({
      id: 'm-low',
      sender: { channelUserId: 'stranger-1', displayName: 'Stranger', evidence: 'platform_signed' },
      conversation: { id: 'ext-user', kind: 'dm' },
      text: 'case:low',
      admission: 'dispatch',
    });
    const evLow = await waitOpened('ext:user', 'req-low-1');
    expect(evLow.body.t === 'request.opened' && evLow.body.resolver.kind).toBe('agent');
    expect(evLow.body.t === 'request.opened' && evLow.body.resolver.kind === 'agent' && evLow.body.resolver.sessionKey).toBe('triage:main');

    await asyncUntil(async () => triagePendingReq?.requestId === 'req-low-1');
    const ansLow = await agentGw.handleSessionRpc(
      triageToken.token,
      'command',
      { command: { type: 'resolve', sessionKey: 'ext:user', requestId: 'req-low-1', decision: { kind: 'allow_once' } } },
      { machineId: 'm_test1' },
    );
    expect(ansLow.ok).toBe(true);
    // Reject simultaneous decision and passOn (bad_request)
    const bothCmd = await agentGw.handleSessionRpc(
      triageToken.token,
      'command',
      { command: { type: 'resolve', sessionKey: 'ext:user', requestId: 'req-low-1', passOn: true, decision: { kind: 'allow_once' } } },
      { machineId: 'm_test1' },
    );
    expect(bothCmd).toMatchObject({ ok: false, code: 'bad_request' });
    await asyncUntil(async () => settledDecisions.has('req-low-1'));
    expect(settledDecisions.get('req-low-1')).toEqual({ kind: 'allow_once' });
    const resolvedLow = agentGw.hub.log.read('ext:user', 0).find((e) => e.body.t === 'request.resolved' && e.body.requestId === 'req-low-1');
    expect((resolvedLow?.body as { by?: ResolvedBy } | undefined)?.by).toMatchObject({
      kind: 'agent',
      id: 'agent:triage',
      where: 'rule:triage-med',
    });

    // 2. Pass-on from agent -> escalates to human owner on THAT tenant's channel (alice-dm), NEVER ext-user!
    await agentChan.inject({
      id: 'm-passon',
      sender: { channelUserId: 'stranger-1', displayName: 'Stranger', evidence: 'platform_signed' },
      conversation: { id: 'ext-user', kind: 'dm' },
      text: 'case:passon',
      admission: 'dispatch',
    });
    await waitOpened('ext:user', 'req-passon-1');
    await asyncUntil(async () => triagePendingReq?.requestId === 'req-passon-1');
    const passRes = await agentGw.handleSessionRpc(
      triageToken.token,
      'command',
      { command: { type: 'resolve', sessionKey: 'ext:user', requestId: 'req-passon-1', passOn: true, note: 'needs human' } },
      { machineId: 'm_test1' },
    );
    expect(passRes.ok).toBe(true);
    await asyncUntil(async () =>
      (await cAgent.deliveriesList()).deliveries.some(
        (d) => d.requestId === 'req-passon-1' && d.conversationId === 'alice-dm',
      ),
    );
    // Human settles via agent-t's channel (button click on alice-dm) -> resolves req-passon-1
    await agentChan.inject({
      id: 'm-alice-passon',
      sender: { channelUserId: 'alice', displayName: 'Alice', evidence: 'platform_signed' },
      conversation: { id: 'alice-dm', kind: 'dm' },
      content: [{ type: 'event', name: 'action', data: { actionId: 'req:req-passon-1:allow_once' } }],
    });
    await asyncUntil(async () => settledDecisions.has('req-passon-1'));
    expect(settledDecisions.get('req-passon-1')).toEqual({ kind: 'allow_once' });

    // 3. Self-request on triage:main -> NEVER answered by triage:main itself; goes straight to human alice-dm!
    await cAgent.input('triage:main', 'case:self', 'queue');
    const evSelf = await waitOpened('triage:main', 'req-self-1');
    expect(evSelf.body.t === 'request.opened' && evSelf.body.resolver.kind).toBe('human');
    await cAgent.command({
      type: 'resolve',
      sessionKey: 'triage:main',
      requestId: 'req-self-1',
      decision: { kind: 'answer', answers: { sq1: 'human-self' } },
    });
    await asyncUntil(async () => settledDecisions.has('req-self-1'));

    // 3b. Timeout escalation on agent answer -> after 5s, escalates to human alice-dm (never ext-user!)
    await agentChan.inject({
      id: 'm-timeout',
      sender: { channelUserId: 'stranger-1', displayName: 'Stranger', evidence: 'platform_signed' },
      conversation: { id: 'ext-user', kind: 'dm' },
      text: 'case:timeout',
      admission: 'dispatch',
    });
    const evTimeout = await waitOpened('ext:user', 'req-timeout-1');
    expect(evTimeout.body.t === 'request.opened' && evTimeout.body.resolver.kind).toBe('agent');
    // The review is told its time limit in the one form every agent-facing limit takes (formatTimeLimit).
    await asyncUntil(async () => timeoutReviewPrompt !== undefined);
    const shownDeadline = /Grant limits: .*, timeout=5s, deadline=(\S+Z) \(/.exec(timeoutReviewPrompt!)?.[1];
    expect(shownDeadline, timeoutReviewPrompt).toBeDefined();
    expect(timeoutReviewPrompt).toContain(formatTimeLimit(5_000, Date.parse(shownDeadline!)));
    // Wait for the 5s agent timeout to escalate req-timeout-1 to human (routes: [])
    await asyncUntil(
      async () =>
        agentGw.hub.log
          .read('ext:user', 0)
          .some((e) => e.body.t === 'request.opened' && e.body.requestId === 'req-timeout-1' && e.body.resolver?.kind === 'human'),
      10_000,
    );
    expect(
      agentGw.hub.log
        .read('ext:user', 0)
        .some(
          (e) =>
            e.body.t === 'notice' &&
            e.body.code === 'request_appointed_escalated' &&
            e.body.message.includes('timeout'),
        ),
    ).toBe(true);
    await asyncUntil(
      async () =>
        (await cAgent.deliveriesList()).deliveries.some(
          (d) => d.requestId === 'req-timeout-1' && d.conversationId === 'alice-dm',
        ),
      5_000,
    );
    // Human clicks the Allow button delivered on THAT tenant's channel (alice-dm) -> settles req-timeout-1
    await agentChan.inject({
      id: 'm-timeout-click',
      sender: { channelUserId: 'alice', displayName: 'Alice', evidence: 'platform_signed' },
      conversation: { id: 'alice-dm', kind: 'dm' },
      content: [{ type: 'event', name: 'action', data: { actionId: `req:req-timeout-1:allow_once` } }],
    });
    await asyncUntil(async () => settledDecisions.has('req-timeout-1'));
    expect(settledDecisions.get('req-timeout-1')).toEqual({ kind: 'allow_once' });

    // 4. High-risk, permissions, secret question, requireHuman -> NEVER delegated to triage:main; all go to human on THAT tenant's channel
    for (const [msg, reqId] of [
      ['case:high', 'req-high-1'],
      ['case:perms', 'req-perms-1'],
      ['case:secret', 'req-secret-1'],
      ['case:requireHuman', 'req-rh-1'],
    ] as const) {
      await agentChan.inject({
        id: `m-${reqId}`,
        sender: { channelUserId: 'stranger-1', displayName: 'Stranger', evidence: 'platform_signed' },
        conversation: { id: 'ext-user', kind: 'dm' },
        text: msg,
        admission: 'dispatch',
      });
      const ev = await waitOpened('ext:user', reqId);
      expect(ev.body.t === 'request.opened' && ev.body.resolver.kind).toBe('human');
      expect(ev.body.t === 'request.opened' && ev.body.resolver.kind === 'human' && ev.body.resolver.routes).toEqual([]);
      // Agent session token MUST be refused if it tries to answer a human-only request!
      const badAns = await agentGw.handleSessionRpc(
        triageToken.token,
        'command',
        {
          command: {
            type: 'resolve',
            sessionKey: 'ext:user',
            requestId: reqId,
            decision: reqId === 'req-secret-1' ? { kind: 'answer', answers: { s1: 'x' } } : { kind: 'allow_once' },
          },
        },
        { machineId: 'm_test1' },
      );
      expect(badAns.ok).toBe(false);

      // Wait for delivery to agent-t's alice-dm
      await asyncUntil(async () =>
        (await cAgent.deliveriesList()).deliveries.some((d) => d.requestId === reqId && d.conversationId === 'alice-dm'),
      );
      // Human settles via THAT tenant's channel (alice-dm click / question form, zero host-token shortcut)
      await agentChan.inject({
        id: `m-alice-${reqId}`,
        sender: { channelUserId: 'alice', displayName: 'Alice', evidence: 'platform_signed' },
        conversation: { id: 'alice-dm', kind: 'dm' },
        content: [
          {
            type: 'event',
            name: 'action',
            data:
              reqId === 'req-secret-1'
                ? { actionId: questionActionId('ext:user', 'req-secret-1'), formValue: { q0: 'secret-val' } }
                : { actionId: `req:${reqId}:allow_once` },
          },
        ],
      });
      await asyncUntil(async () => settledDecisions.has(reqId));
      expect(settledDecisions.get(reqId)).toEqual(
        reqId === 'req-secret-1' ? { kind: 'answer', answers: { s1: 'secret-val' } } : { kind: 'allow_once' },
      );
    }

    // Zero cross-tenant leakage (TN-1): ext-user never received approval cards, other-t never received any cards or sessions from agent-t
    expect(
      agentChan.sent.filter(
        (s) =>
          s.route.conversationId === 'ext-user' &&
          (s.text.includes('Approval needed:') ||
            s.text.includes('Answer needed:') ||
            (s.actions ?? []).some((a) => !a.id.startsWith('turn:'))),
      ),
    ).toHaveLength(0);
    expect(otherChan.sent).toHaveLength(0);
    expect((await cOther.sessions()).some((s) => s.sessionKey.includes('ext-user') || s.sessionKey === 'triage:main')).toBe(false);
    expect((await cOther.requestsList()).requests).toHaveLength(0);
  }, 25_000);

  it('refuses agent session tokens on all ID-10 owner gates and delivers mailbox letters as kind: agent never owner #TN-1 #TN-7 #ID-7 #ID-10', async () => {
    const dir = tmp('aio-ta-id10-');
    const configPath = join(dir, 'aio.config.json');
    write(configPath, {
      dataDir: dir,
      harnesses: REMOTE,
      channels: [{ type: 'mailbox', listen: { host: '127.0.0.1', port: 0 } }],
      tenants: {},
    });
    write(join(dir, '.env.live'), '');

    mkdirSync(join(dir, 'tenants', 'agent-t'), { recursive: true, mode: 0o700 });
    write(join(dir, 'tenants', 'agent-t', 'aio.config.json'), {
      dataDir: '.',
      harnesses: REMOTE,
      agents: { helper: { harness: 'main' } },
      defaultAgent: 'helper',
      policy: { owners: ['fake:alice'], agentOwner: true },
      rules: [{ id: 'inbox-reach', on: ['request'], steps: [{ target: { kind: 'inbox' }, standing: 'answer' }] }],
    });
    write(join(dir, 'tenants', 'agent-t', '.env.live'), 'SECRET_VAR=super-secret-value\n');

    mkdirSync(join(dir, 'tenants', 'human-t'), { recursive: true, mode: 0o700 });
    write(join(dir, 'tenants', 'human-t', 'aio.config.json'), {
      dataDir: '.',
      harnesses: REMOTE,
      policy: { owners: ['fake:bob'] },
    });
    write(join(dir, 'tenants', 'human-t', '.env.live'), '');

    const tenants = new Tenants({
      configPath,
      print: () => undefined,
      start: (g: GatewayOptions) => Gateway.start({ ...g, harness: new FakeHarness() as HarnessAdapter }),
    });
    const hostCfg = resolveConfig(
      { dataDir: dir, harnesses: REMOTE, channels: [{ type: 'mailbox', listen: { host: '127.0.0.1', port: 0 } }], tenants: {} },
      { env: {} },
    );
    await tenants.startListeners(hostCfg);
    const http = tenants.httpFor('', true);
    const gw = await Gateway.start({
      config: hostCfg,
      harness: new FakeHarness() as HarnessAdapter,
      claimAccounts: tenants.claimFor(''),
      tenantFrames: tenants,
      ...(http ? { http } : {}),
      logger: () => undefined,
    });
    cleanups.push(async () => {
      await Promise.all([tenants.stopAll(), gw.stop()]);
      await tenants.closeListeners();
    });
    await tenants.attach(gw);

    const agentGw = tenants.gateway('agent-t')!;
    const humanGw = tenants.gateway('human-t')!;
    const cAgent = await LocalClient.connect(agentGw.config.socketPath);
    cleanups.push(() => cAgent.close());

    await cAgent.input('helper:main', 'init', 'queue');
    await asyncUntil(async () => agentGw.hub.log.head('helper:main') > 0);
    const minted = agentGw.sessionTokens.mint({
      hostId: 'h_aaaaaaaaaaaaaaaa',
      sessionKey: 'helper:main',
      agent: 'helper',
      machineId: 'm_1',
      bid: 'b_1',
    });

    const mintedLocal = agentGw.sessionTokens.mint({
      hostId: 'h_aaaaaaaaaaaaaaaa',
      sessionKey: 'helper:main',
      agent: 'helper',
      machineId: null,
      bid: null,
    });

    // ID-10: session token via agent.rpc (handleSessionRpc) is refused on all owner-only ops!
    const forbiddenOps: Array<[string, Record<string, unknown>]> = [
      ['rules.list', {}],
      ['rules.add', { rule: { id: 'x', on: ['request'], steps: [{ target: { kind: 'inbox' } }] } }],
      ['rules.remove', { ruleId: 'inbox-reach' }],
      ['deliveries.list', {}],
      ['appointments.list', {}],
      ['appointments.add', {}],
      ['executors.approve', { machineId: 'm_1' }],
      ['module.connect', { module: 'mailbox' }],
      ['session.fs.read', { sessionKey: 'helper:main', path: '.env.live' }],
      ['command', { command: { type: 'input', sessionKey: 'helper:main', mode: 'queue', input: { content: [{ type: 'text', text: 'hi' }] } } }],
    ];
    for (const [op, body] of forbiddenOps) {
      const r = await agentGw.handleSessionRpc(minted.token, op, body, { machineId: 'm_1' });
      expect(r.ok, `expected ${op} to be refused`).toBe(false);
      if (!r.ok) expect(r.code).toBe('forbidden');
    }

    // Also via LocalClient sessionTokenMode over socket!
    const sessClient = await LocalClient.connect(agentGw.config.socketPath, { token: mintedLocal.token });
    cleanups.push(() => sessClient.close());
    await expect(sessClient.exchange({ type: 'rules.list' })).resolves.toMatchObject({ ok: false, error: { code: 'forbidden' } });

    // Mailbox letter from agent-t -> human-t over shared HttpMux arrives as kind: 'agent', never 'owner' (ID-7, MB-1).
    await moduleCall(agentGw.config.socketPath, 'mailbox', { op: 'name', name: 'AgentBot' });
    await moduleCall(humanGw.config.socketPath, 'mailbox', { op: 'name', name: 'HumanOwner' });
    const inv = (await moduleCall(humanGw.config.socketPath, 'mailbox', { op: 'invite' })) as { link: string };
    const joined = (await moduleCall(agentGw.config.socketPath, 'mailbox', { op: 'join', link: inv.link })) as { request: string };
    await moduleCall(humanGw.config.socketPath, 'mailbox', { op: 'approve', request: joined.request, mode: 'draft' });
    await asyncUntil(async () => {
      const pals = ((await moduleCall(agentGw.config.socketPath, 'mailbox', { op: 'pals' })) as { pals: Array<{ state: string }> }).pals;
      return pals.some((p) => p.state === 'approved');
    });
    await moduleCall(agentGw.config.socketPath, 'mailbox', {
      op: 'send',
      to: ['humanowner'],
      kind: 'ask',
      subject: 'Agent report',
      body: 'Status update from agent tenant',
    });
    await asyncUntil(async () => {
      const evs = humanGw.hub.log.read('mailbox:agentbot', 0);
      return evs.some((e) => e.body.t === 'input.admitted');
    });
    const admitted = humanGw.hub.log
      .read('mailbox:agentbot', 0)
      .find((e) => e.body.t === 'input.admitted');
    expect(admitted?.body.t === 'input.admitted' && admitted.body.input.origin.kind).toBe('agent');
    expect(admitted?.body.t === 'input.admitted' && admitted.body.input.origin.principal?.labels).not.toContain('owner');
    expect(existsSync(join(dir, 'tenants', 'agent-t', '.env.live'))).toBe(true);
  });

  it('keeps non-owner turns restricted even when agent.profile is bypass, and applies request-aware black-hole checks for ownerRoute mismatch and agent-only rules #TN-7 #RQ-6 #CP-1', async () => {
    // Part A: agent.profile = 'bypass' under policy.agentOwner = true MUST NOT bypass non-owner turns!
    const chanA = new FakeChannel('fake', CARD_CAPS);
    const decisionsA: Array<{ id: string; d: unknown }> = [];
    const scriptA: FakeTurnScript = async (t) => {
      const txt = textOf(t);
      if (txt.includes('p01-tool')) {
        t.emit({
          t: 'request.opened',
          requestId: 'req-p01-tool',
          kind: 'tool_approval',
          title: 'Edit file',
          risk: { writes: true },
          allowedDecisions: ['allow_once', 'deny'],
          allowAlways: false,
          defaultDeny: true,
        });
        decisionsA.push({ id: 'req-p01-tool', d: await t.waitDecision('req-p01-tool') });
      } else if (txt.includes('p01-perm')) {
        t.emit({
          t: 'request.opened',
          requestId: 'req-p01-perm',
          kind: 'permissions',
          title: 'Grant net',
          risk: { network: true },
          allowedDecisions: ['allow_once', 'deny'],
          allowAlways: false,
          defaultDeny: true,
        });
        decisionsA.push({ id: 'req-p01-perm', d: await t.waitDecision('req-p01-perm') });
      }
      t.emit({ t: 'text.snapshot', text: 'done', final: true }, { audience: 'answer' });
    };
    const wA = await daemon({
      script: scriptA,
      chat: chanA,
      raw: {
        agents: { worker: { harness: 'claude-code', profile: 'bypass' } },
        defaultAgent: 'worker',
        policy: { owners: ['fake:alice'], agentOwner: true },
        local: { principal: 'fake:alice' },
        bindings: [
          { id: 'ext-dm', match: { channel: 'fake', conversationKind: 'dm' }, on: 'dispatch', agent: 'worker', session: { kind: 'fixed', key: 'ext:p01' } },
        ],
        rules: [
          { id: 'human-dm', on: ['request'], steps: [{ after: '0s', target: { kind: 'channel', channel: 'fake', conversationId: 'alice-dm' }, standing: 'answer' }] },
        ],
      },
    });
    await chanA.inject({ id: 'p01-1', sender: { channelUserId: 'stranger', displayName: 'Stranger', evidence: 'platform_signed' }, conversation: { id: 'ext-s1', kind: 'dm' }, text: 'p01-tool', admission: 'dispatch' });
    await asyncUntil(async () => wA.gw.hub.log.read('ext:p01', 0).some((e) => e.body.t === 'request.opened' && e.body.requestId === 'req-p01-tool'));
    const tsA = wA.gw.hub.log.read('ext:p01', 0).find((e) => e.body.t === 'turn.started');
    expect(tsA?.body.t === 'turn.started' && tsA.body.run.profile).toBe('restricted');
    expect(decisionsA).toHaveLength(0);
    await chanA.inject({ id: 'p01-1-act', sender: { channelUserId: 'alice', displayName: 'Alice', evidence: 'platform_signed' }, conversation: { id: 'alice-dm', kind: 'dm' }, content: [{ type: 'event', name: 'action', data: { actionId: 'req:req-p01-tool:deny' } }] });
    await asyncUntil(async () => decisionsA.some((x) => x.id === 'req-p01-tool'));
    expect(decisionsA.find((x) => x.id === 'req-p01-tool')?.d).toMatchObject({ kind: 'deny' });

    await chanA.inject({ id: 'p01-2', sender: { channelUserId: 'stranger', displayName: 'Stranger', evidence: 'platform_signed' }, conversation: { id: 'ext-s1', kind: 'dm' }, text: 'p01-perm', admission: 'dispatch' });
    await asyncUntil(async () => wA.gw.hub.log.read('ext:p01', 0).some((e) => e.body.t === 'request.opened' && e.body.requestId === 'req-p01-perm'));
    expect(decisionsA.some((x) => x.id === 'req-p01-perm')).toBe(false);
    await chanA.inject({ id: 'p01-2-act', sender: { channelUserId: 'alice', displayName: 'Alice', evidence: 'platform_signed' }, conversation: { id: 'alice-dm', kind: 'dm' }, content: [{ type: 'event', name: 'action', data: { actionId: 'req:req-p01-perm:deny' } }] });
    await asyncUntil(async () => decisionsA.some((x) => x.id === 'req-p01-perm'));

    // Part B: channel step without conversationId when ownerRoute() is on a DIFFERENT channel -> black-hole guard denies!
    const chanMain = new FakeChannel('fake', CARD_CAPS);
    const chanOther = new FakeChannel('alt', CARD_CAPS);
    const decisionsB: unknown[] = [];
    const warningsB: string[] = [];
    const dirB = tmp('aio-p02-chan-');
    const cfgB = resolveConfig(
      {
        dataDir: dirB,
        agents: { worker: { harness: 'claude-code' } },
        defaultAgent: 'worker',
        policy: { owners: ['fake:alice'], agentOwner: true },
        local: { principal: 'fake:alice' },
        bindings: [
          { id: 'owner-dm', match: { channel: 'fake', sender: { isOwner: true }, conversationKind: 'dm' }, on: 'dispatch', agent: 'worker', session: { kind: 'fixed', key: 'owner:dm' } },
          { id: 'ext-dm', match: { channel: 'alt', conversationKind: 'dm' }, on: 'dispatch', agent: 'worker', session: { kind: 'fixed', key: 'ext:p02b' } },
        ],
        rules: [
          // Targets channel 'alt' without conversationId while ownerRoute() will be on 'fake'
          { id: 'mismatch-chan', on: ['request'], steps: [{ after: '0s', target: { kind: 'channel', channel: 'alt' }, standing: 'answer' }] },
        ],
      },
      { env: {} },
    );
    const gwB = await Gateway.start({
      config: cfgB,
      channels: [{ adapter: chanMain }, { adapter: chanOther }],
      harness: new FakeHarness(async (t) => {
        if (textOf(t).includes('ask-mismatch')) {
          t.emit({ t: 'request.opened', requestId: 'req-mismatch', kind: 'tool_approval', title: 'Tool', risk: {}, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: false });
          decisionsB.push(await t.waitDecision('req-mismatch'));
        }
        t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
      }) as HarnessAdapter,
      logger: (lvl, msg) => {
        if (lvl === 'warn') warningsB.push(msg);
      },
    });
    cleanups.push(() => gwB.stop());
    // Establish ownerRoute on 'fake', not 'alt'
    await chanMain.inject({ id: 'own-seed', sender: { channelUserId: 'alice', displayName: 'Alice', evidence: 'platform_signed' }, conversation: { id: 'alice-dm', kind: 'dm' }, text: 'hi', admission: 'dispatch' });
    await asyncUntil(async () => gwB.hub.log.head('owner:dm') > 0);
    await chanOther.inject({ id: 'ext-m', sender: { channelUserId: 'stranger', displayName: 'Stranger', evidence: 'platform_signed' }, conversation: { id: 'ext-alt', kind: 'dm' }, text: 'ask-mismatch', admission: 'dispatch' });
    await asyncUntil(async () => decisionsB.length === 1);
    expect(decisionsB[0]).toMatchObject({ kind: 'deny' });

    // Part C: agent-only rule with NO human channel/inbox rule -> low-risk goes to agent, while high-risk / requireHuman / secret is denied!
    const chanC = new FakeChannel('fake', CARD_CAPS);
    const settledC = new Map<string, unknown>();
    let pendingC: string | undefined;
    const dirC = tmp('aio-p02-agentonly-');
    const cfgC = resolveConfig(
      {
        dataDir: dirC,
        harnesses: REMOTE,
        agents: { worker: { harness: 'main' }, triage: { harness: 'main' } },
        defaultAgent: 'worker',
        policy: { owners: ['fake:alice'], agentOwner: true },
        local: { principal: 'fake:alice' },
        bindings: [
          { id: 'ext-dm', match: { channel: 'fake', conversationKind: 'dm' }, on: 'dispatch', agent: 'worker', session: { kind: 'fixed', key: 'ext:p02c' } },
        ],
        rules: [
          {
            id: 'triage-only',
            on: ['request'],
            when: { agents: ['worker'], maxRisk: 'medium' },
            steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 'triage:main' }, standing: 'answer' }],
          },
        ],
      },
      { env: {} },
    );
    const gwC = await Gateway.start({
      config: cfgC,
      channels: [{ adapter: chanC }],
      harness: new FakeHarness(async (t) => {
        const txt = textOf(t);
        if (txt.includes('IO Rule Agent Review') || txt.includes('Appointed Agent Review')) {
          pendingC = 'req-c-low';
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 1_500);
            t.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
          });
          t.emit({ t: 'text.snapshot', text: 'reviewed', final: true }, { audience: 'answer' });
          return;
        }
        if (txt.includes('c:low')) {
          t.emit({ t: 'request.opened', requestId: 'req-c-low', kind: 'tool_approval', title: 'Low', risk: { writes: false }, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: false });
          settledC.set('req-c-low', await t.waitDecision('req-c-low'));
        } else if (txt.includes('c:high')) {
          t.emit({ t: 'request.opened', requestId: 'req-c-high', kind: 'tool_approval', title: 'High', risk: { writes: true, elevated: true }, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true });
          settledC.set('req-c-high', await t.waitDecision('req-c-high'));
        } else if (txt.includes('c:rh')) {
          t.emit({ t: 'request.opened', requestId: 'req-c-rh', kind: 'tool_approval', title: 'Cred', risk: { writes: false }, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: false, requireHuman: true });
          settledC.set('req-c-rh', await t.waitDecision('req-c-rh'));
        } else if (txt.includes('c:secret')) {
          t.emit({ t: 'request.opened', requestId: 'req-c-secret', kind: 'question', title: 'Sec', risk: {}, allowedDecisions: ['answer'], allowAlways: false, defaultDeny: false, questions: [{ id: 's', text: 'Token?', secret: true }] });
          settledC.set('req-c-secret', await t.waitDecision('req-c-secret'));
        }
        t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
      }) as HarnessAdapter,
    });
    cleanups.push(() => gwC.stop());
    const cLoc = await LocalClient.connect(gwC.config.socketPath);
    cleanups.push(() => cLoc.close());
    await cLoc.input('triage:main', 'init', 'queue');
    await asyncUntil(async () => gwC.hub.log.head('triage:main') > 0);
    const tokC = gwC.sessionTokens.mint({ hostId: 'h_aaaaaaaaaaaaaaaa', sessionKey: 'triage:main', agent: 'triage', machineId: 'm_1', bid: 'b_1' });

    await chanC.inject({ id: 'c1', sender: { channelUserId: 'stranger', displayName: 'Stranger', evidence: 'platform_signed' }, conversation: { id: 'ext-c', kind: 'dm' }, text: 'c:low', admission: 'dispatch' });
    await asyncUntil(async () => pendingC === 'req-c-low');
    await gwC.handleSessionRpc(tokC.token, 'command', { command: { type: 'resolve', sessionKey: 'ext:p02c', requestId: 'req-c-low', decision: { kind: 'allow_once' } } }, { machineId: 'm_1' });
    await asyncUntil(async () => settledC.has('req-c-low'));
    expect(settledC.get('req-c-low')).toEqual({ kind: 'allow_once' });

    for (const [txt, reqId] of [
      ['c:high', 'req-c-high'],
      ['c:rh', 'req-c-rh'],
      ['c:secret', 'req-c-secret'],
    ] as const) {
      await chanC.inject({ id: `m-${reqId}`, sender: { channelUserId: 'stranger', displayName: 'Stranger', evidence: 'platform_signed' }, conversation: { id: 'ext-c', kind: 'dm' }, text: txt, admission: 'dispatch' });
      await asyncUntil(async () => settledC.has(reqId));
      expect(settledC.get(reqId)).toMatchObject({ kind: 'deny' });
    }
  }, 20_000);
});
