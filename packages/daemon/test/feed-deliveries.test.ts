import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Type } from '@sinclair/typebox';
import {
  OwnerByRule,
  type ChannelAdapter,
  type ChannelCaps,
  type ChannelContext,
  type FeedDelivery,
  type KernelContext,
  type ModuleManifest,
  type Origin,
  type RenderedMessage,
  type ReplyRoute,
  type SendOp,
  type SendResult,
} from '@agents-io/protocol';
import { DatabaseSync } from 'node:sqlite';
import { LarkBotAdapter } from '@agents-io/channel-lark-bot';
import { Hub, MemoryOutboxStore, MemorySessionLog, Outbox, WaitDispatcher, WaitRegistry } from '@agents-io/session';
import { FakeChannel, defaultChannelCaps, fakeEnvelope, type FakeTurnScript } from '@agents-io/testkit';
import { FeedDeliverer, FEATURES, ModuleRegistry, RequestWaitStore, resolveConfig } from '@agents-io/kernel';
import { FakeLark } from '../../../channel/lark-bot/test/fake-lark.js';
import { builtinModules } from '../src/bundle.js';
import { formatDeliveryLines } from '../src/cli.js';
import { cli } from './cli-helpers.js';
import { cleanups, daemon as startDaemon, tmp, until } from './helpers.js';

const NO_BUTTONS_EDIT_CAPS: ChannelCaps = {
  ...defaultChannelCaps,
  buttons: false,
  edit: true,
  approvals: 'none',
  defaultTier: 'full',
};

async function asyncUntil(fn: () => Promise<boolean>, ms = 4000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`asyncUntil timed out after ${ms}ms`);
}

const NO_BUTTONS_NO_EDIT_CAPS: ChannelCaps = {
  ...defaultChannelCaps,
  buttons: false,
  edit: false,
  approvals: 'none',
  defaultTier: 'full',
};

const CARD_EDIT_CAPS: ChannelCaps = {
  ...defaultChannelCaps,
  buttons: true,
  edit: true,
  approvals: 'buttons',
  defaultTier: 'card',
};

class CanonicalFakeChannel extends FakeChannel {
  private readonly canonicalMap = new Map<string, string>();
  sendDelayMs = 0;

  constructor(
    id: string,
    capsValue: ChannelCaps,
    private readonly onBeforeSend?: (route: ReplyRoute, msg: RenderedMessage) => Promise<void> | void,
  ) {
    super(id, capsValue);
  }

  mapCanonical(fromConvId: string, canonicalConvId: string): void {
    this.canonicalMap.set(fromConvId, canonicalConvId);
  }

  override async send(route: ReplyRoute, msg: RenderedMessage, op: SendOp): Promise<SendResult> {
    if (this.onBeforeSend) await this.onBeforeSend(route, msg);
    if (this.sendDelayMs > 0) await new Promise((r) => setTimeout(r, this.sendDelayMs));
    const r = await super.send(route, msg, op);
    const canonical = this.canonicalMap.get(route.conversationId);
    return { ...r, ...(canonical ? { providerConversationId: canonical } : {}) };
  }
}

describe('feed.deliveries config validation', () => {
  it('rejects empty/reserved channels, duplicate ids, and control characters in labels #FD-1', () => {
    expect(() => resolveConfig({ feed: { routes: [{ to: { channel: 'local', conversationId: 'c1' } }] } }, { env: {}, cwd: '/tmp' })).toThrow(/reserved core channel/);
    expect(() => resolveConfig({ feed: { routes: [{ to: { channel: 'agent', conversationId: 'c1' } }] } }, { env: {}, cwd: '/tmp' })).toThrow(/reserved core channel/);
    expect(() => resolveConfig({ feed: { routes: [{ to: { channel: ' ', conversationId: 'c1' } }] } }, { env: {}, cwd: '/tmp' })).toThrow(/valid non-empty channel id/);
    expect(() =>
      resolveConfig({
        feed: {
          routes: [
            { id: 'dup', to: { channel: 'bot-a', conversationId: 'c1' } },
            { id: 'dup', to: { channel: 'bot-b', conversationId: 'c2' } },
          ],
        },
      }, { env: {}, cwd: '/tmp' }),
    ).toThrow(/duplicated/);
    expect(() =>
      resolveConfig({
        feed: {
          routes: [{ label: 'bad\u0000label', to: { channel: 'bot-a', conversationId: 'c1' } }],
        },
      }, { env: {}, cwd: '/tmp' }),
    ).toThrow(/control characters/);
  });
});

describe('feed.deliveries routing, dedup, quiet default, ACL, channel resolution, and closing', () => {
  it('routes by when/agents/enabled, deduplicates duplicate rules, mirrors, and waits, and never leaks non-owner requests #FD-1 #FD-3', async () => {
    const cardBot = new FakeChannel('card-bot', CARD_EDIT_CAPS);
    const textBot = new FakeChannel('text-bot', NO_BUTTONS_NO_EDIT_CAPS);
    const disabledBot = new FakeChannel('disabled-bot', CARD_EDIT_CAPS);
    const coderOnlyBot = new FakeChannel('coder-bot', CARD_EDIT_CAPS);

    const script: FakeTurnScript = async (t) => {
      const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
      if (text.includes('ask-approval')) {
        t.emit({
          t: 'request.opened',
          requestId: `req-ap-${t.turnId}`,
          kind: 'tool_approval',
          title: 'Run shell command',
          risk: { writes: true },
          inputPreview: 'echo token=sk-secret-1234567890abcdef',
          allowedDecisions: ['allow_once', 'allow_session', 'deny'],
          allowAlways: true,
          defaultDeny: true,
        });
        const d = await t.waitDecision(`req-ap-${t.turnId}`);
        t.emit({ t: 'text.snapshot', text: `ap:${d.kind}`, final: true }, { audience: 'answer' });
        return;
      }
      if (text.includes('fail-turn')) {
        t.emit({ t: 'text.snapshot', text: 'partial before fail', final: true }, { audience: 'answer' });
        throw new Error('boom');
      }
      t.emit({ t: 'text.snapshot', text: `done:${text}`, final: true }, { audience: 'answer' });
    };

    const w = await startDaemon({
      script,
      moreChannels: [cardBot, textBot, disabledBot, coderOnlyBot],
      policy: {
        owners: ['fake:alice', 'card-bot:alice', 'text-bot:alice'],
        identify: async (a) => {
          if (a.channelUserId === 'bob') return { kind: 'human', principal: { id: 'fake:bob', labels: ['guest'] } };
          if (a.channelUserId === 'alice') return { kind: 'human', principal: { id: `${a.channel}:alice`, labels: ['owner'] } };
          return { kind: 'human', principal: null };
        },
        resolve: async (req, ctx) => {
          if (ctx.inputs.some((i) => i.origin.principal?.id === 'fake:bob')) {
            return { kind: 'human', principals: ['fake:bob'], routes: [] };
          }
          if (req.kind === 'question') return { kind: 'auto', decision: { kind: 'deny', message: 'no route' } };
          return { kind: 'human', principals: ['fake:alice'], routes: [] };
        },
      },
      raw: {
        harnesses: { cc: { use: 'claude-code' } },
        agents: {
          main: { harness: 'cc' },
          coder: { harness: 'cc' },
        },
        defaultAgent: 'main',
        policy: {
          owners: ['fake:alice', 'card-bot:alice', 'text-bot:alice'],
        },
        bindings: [
          { id: 'alice-coder', match: { channel: 'fake', principal: 'fake:alice', conversation: 'c-coder' }, on: 'dispatch', agent: 'coder', session: { key: 's:alice-coder' } },
          { id: 'alice-fake', match: { channel: 'fake', principal: 'fake:alice' }, on: 'dispatch', agent: 'main', session: { key: 's:alice-main' } },
          { id: 'bob-fake', match: { channel: 'fake', principal: 'fake:bob' }, on: 'dispatch', agent: 'main', session: { key: 's:bob-guest' } },
        ],
        feed: {
          routes: [
            { id: 'card-1', when: ['approval', 'failed', 'letter', 'finished'], to: { channel: 'card-bot', account: 'default', conversationId: 'chat-owner' }, label: 'card' },
            // Duplicate rule targeting same destination must not double-send.
            { id: 'card-dup', when: ['request', 'failed', 'letter', 'finished'], to: { channel: 'card-bot', account: 'default', conversationId: 'chat-owner' }, label: 'card2' },
            { id: 'text-1', when: ['request', 'failed', 'letter', 'finished'], to: { channel: 'text-bot', account: 'default', conversationId: 'dm-owner' }, label: 'text' },
            { id: 'off-1', when: ['request', 'failed', 'letter', 'finished'], to: { channel: 'disabled-bot', account: 'default', conversationId: 'chat-off' }, enabled: false },
            { id: 'coder-1', when: ['request', 'finished'], agents: ['coder'], to: { channel: 'coder-bot', account: 'default', conversationId: 'chat-coder' } },
            // Fake DM rule to test active-turn mirror and WaitDispatcher dedup on fake:alice DM.
            { id: 'fake-dm', when: ['request', 'finished'], to: { channel: 'fake', account: 'default', conversationId: 'c1' } },
          ],
        },
      },
    });

    const c = await w.client();
    expect(await c.features()).toContain('feed.deliveries');

    // 1. FD-3 Quiet default: unwatched completed turn produces ZERO feed notices and ZERO channel deliveries.
    await c.command({ type: 'input', sessionKey: 's:quiet', input: { content: [{ type: 'text', text: 'quiet-work' }] }, mode: 'queue' });
    await until(() => w.gw.hub.log.read('s:quiet', 0).some((e) => e.body.t === 'turn.completed'));
    expect(cardBot.sent).toHaveLength(0);
    expect(textBot.sent).toHaveLength(0);
    expect(disabledBot.sent).toHaveLength(0);

    // 2. Non-owner (Bob) request must NEVER fan out to feed.routes (#FD-1).
    await w.chat.inject({ id: 'bob-msg-1', sender: { channelUserId: 'bob', evidence: 'platform_signed' }, conversation: { id: 'c-bob', kind: 'dm' }, text: 'ask-approval' });
    await until(() => w.gw.hub.snapshot('s:bob-guest').pendingRequests.length === 1);
    await new Promise((r) => setTimeout(r, 30));
    expect(cardBot.sent).toHaveLength(0);
    expect(textBot.sent).toHaveLength(0);

    // 3. Owner request on headless session fans out once per destination (dedups card-dup, skips disabledBot & coderBot), redacts secret preview.
    await c.command({ type: 'input', sessionKey: 's:owner-headless', input: { content: [{ type: 'text', text: 'ask-approval' }] }, mode: 'queue' });
    await until(() => cardBot.sent.length === 1 && textBot.sent.length === 1);
    expect(disabledBot.sent).toHaveLength(0);
    expect(coderOnlyBot.sent).toHaveLength(0);
    expect(cardBot.sent[0]!.msg.actions?.map((a) => a.id)).toHaveLength(3);
    expect(JSON.stringify(cardBot.sent[0]!.msg)).not.toContain('sk-secret-1234567890abcdef');
    expect(textBot.sent[0]!.msg.text).toContain('1. Allow once');
    expect(textBot.sent[0]!.msg.text).not.toContain('sk-secret-1234567890abcdef');

    // Settle it so later counts stay clean.
    const reqId1 = w.gw.hub.snapshot('s:owner-headless').pendingRequests[0]!.requestId;
    await c.command({ type: 'resolve', sessionKey: 's:owner-headless', requestId: reqId1, decision: { kind: 'allow_once' } });
    await until(() => cardBot.sent[0]!.edits.length === 1 && textBot.sent.length === 2);

    // 4. Active turn mirror dedup: request opened on fake:alice turn in conversation 'c1' must NOT double-send to fake-dm rule (#FD-1).
    const fakeSentBefore = w.chat.sent.length;
    await w.chat.inject({ id: 'alice-msg-1', sender: { channelUserId: 'alice', evidence: 'platform_signed' }, conversation: { id: 'c1', kind: 'dm' }, text: 'ask-approval' });
    await until(() => w.gw.hub.snapshot('s:alice-main').pendingRequests.length === 1);
    await until(() => cardBot.sent.length === 2);
    // Compositor sends the turn card on fake:c1, but feedDeliverer records mirrored: true without a second card on fake!
    await new Promise((r) => setTimeout(r, 30));
    const fakeReceipts = (await c.deliveriesList({ sessionKey: 's:alice-main' })).deliveries.filter((d) => d.channel === 'fake');
    expect(fakeReceipts).toHaveLength(1);
    expect(fakeReceipts[0]!.status).toBe('sent');
    expect(fakeReceipts[0]!.providerMessageId).toBeUndefined();
    expect(w.chat.sent.length - fakeSentBefore).toBeLessThanOrEqual(1);
    const reqId2 = w.gw.hub.snapshot('s:alice-main').pendingRequests[0]!.requestId;
    await c.command({ type: 'resolve', sessionKey: 's:alice-main', requestId: reqId2, decision: { kind: 'deny' } });
    await until(() => cardBot.sent[1]!.edits.length === 1 && textBot.sent.length === 4);

    // 5. Failed turn delivers `failed` immediately even at turnNoticeAfterMs=0 (#FD-3).
    await c.command({ type: 'input', sessionKey: 's:fail-1', input: { content: [{ type: 'text', text: 'fail-turn' }] }, mode: 'queue' });
    await until(() => cardBot.sent.length === 3 && textBot.sent.length === 5);
    expect(cardBot.sent[2]!.msg.text).toContain('Turn failed');

    // 6. session.tell targeting "owner" delivers as `letter` (#FD-3).
    await c.tell({ target: 'owner', line: 'Build ready', from: 's:builder' });
    await until(() => cardBot.sent.length === 4 && textBot.sent.length === 6);
    expect(cardBot.sent[3]!.msg.text).toContain('Build ready');

    // 7. Feed-only wait (route: 'none') on a watched session fans out `finished` to matching rules,
    //    whereas a wait WITH a matching route (`fake:c1`) deduplicates viaWait (#FD-1, #FD-3).
    await c.waitAdd({ child: { sessionKey: 's:watched-none' }, waiter: { person: 'fake:alice', route: 'none' }, until: 'turn' });
    await c.command({ type: 'input', sessionKey: 's:watched-none', input: { content: [{ type: 'text', text: 'watched-work' }] }, mode: 'queue' });
    await until(() => cardBot.sent.length === 5 && textBot.sent.length === 7);
    expect(cardBot.sent[4]!.msg.text).toContain('s:watched-none');

    const fakeBeforeWait = w.chat.sent.length;
    await c.waitAdd({
      child: { sessionKey: 's:watched-fake' },
      waiter: { person: 'fake:alice', route: { channel: 'fake', account: 'default', conversationId: 'c1' } },
      until: 'turn',
    });
    await c.command({ type: 'input', sessionKey: 's:watched-fake', input: { content: [{ type: 'text', text: 'watched-route' }] }, mode: 'queue' });
    await until(() => w.chat.sent.slice(fakeBeforeWait).some((m) => m.msg.text.includes('turn completed')));
    await asyncUntil(async () => (await c.deliveriesList({ sessionKey: 's:watched-fake' })).deliveries.some((d) => d.channel === 'fake' && d.category === 'finished'));
    // WaitDispatcher sent 1 end line on fake:c1; FeedDeliverer did NOT send a second finished notice on fake:c1!
    expect(w.chat.sent.slice(fakeBeforeWait).filter((m) => m.msg.text.includes('turn completed'))).toHaveLength(1);

    // 8. agents allowlist: coder-bot ignores main turns and DOES receive coder-agent turns (#FD-1).
    await w.gw.lanes.get('s:quiet')?.close();
    const mainTurn = await c.command({ type: 'input', sessionKey: 's:coder-1', input: { content: [{ type: 'text', text: 'ignored-by-coder-bot' }] }, mode: 'queue' });
    expect(mainTurn).toBeDefined();
    await until(() => w.gw.hub.log.read('s:coder-1', 0).some((e) => e.body.t === 'turn.completed'));
    expect(coderOnlyBot.sent).toHaveLength(0);

    await w.chat.inject({ id: 'alice-coder-1', sender: { channelUserId: 'alice', evidence: 'platform_signed' }, conversation: { id: 'c-coder', kind: 'dm' }, text: 'ask-approval' });
    await until(() => coderOnlyBot.sent.length === 1);
    const coderReqId = w.gw.hub.snapshot('s:alice-coder').pendingRequests[0]!.requestId;
    await c.command({ type: 'resolve', sessionKey: 's:alice-coder', requestId: coderReqId, decision: { kind: 'allow_once' } });
    await until(() => coderOnlyBot.sent[0]!.edits.length === 1);
  });

  it('persists receipts across restart, enforces owner-only ACL on deliveries.list and KernelContext.deliveries, and supports aio deliveries CLI #FD-2 #ID-10', async () => {
    const dir = tmp();
    const cardBot1 = new FakeChannel('card-bot', CARD_EDIT_CAPS);

    let modCtx!: KernelContext;
    const probeMod: ModuleManifest = {
      id: 'deliv-probe',
      kind: 'feature',
      needs: ['kernel:deliveries'],
      config: {
        section: 'delivProbe',
        defaultEnabled: true,
        schema: { ownerBy: Type.Optional(Type.Array(OwnerByRule)) },
        resolve: (raw) => raw,
      },
      setup: (k) => {
        modCtx = k;
        return {};
      },
    };
    const registry = new ModuleRegistry([...builtinModules.modules, { manifest: probeMod, origin: 'module' as const }]);

    const script: FakeTurnScript = async (t) => {
      t.emit({
        t: 'request.opened',
        requestId: `req-persist-${t.turnId}`,
        kind: 'tool_approval',
        title: 'Deploy artifact',
        risk: {},
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      });
      await t.waitDecision(`req-persist-${t.turnId}`);
      t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
    };

    const raw = {
      backends: { alpha: {} },
      policy: { owners: ['fake:alice'] },
      delivProbe: { ownerBy: [{ tenant: 'default' }] },
      feed: {
        routes: [{ id: 'primary', when: ['request', 'letter'], to: { channel: 'card-bot', account: 'default', conversationId: 'chat-1' }, label: 'card' }],
      },
    };

    const w1 = await startDaemon({
      dir,
      script,
      moreChannels: [cardBot1],
      moduleRegistry: registry,
      policy: {
        owners: ['fake:alice'],
        resolve: () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }),
      },
      raw,
    });

    const ownerOrigin: Origin = {
      kind: 'human',
      principal: { id: 'fake:alice', labels: ['owner'] },
      evidence: 'device_only',
      via: 'module:deliv-probe',
      adapter: 'display-relay',
      by: { tenant: 'default' },
    } as Origin;
    const spoofOrigin: Origin = {
      kind: 'human',
      principal: { id: 'fake:alice', labels: ['owner'] },
      evidence: 'device_only',
      via: 'module:deliv-probe',
      adapter: 'display-relay',
      by: { tenant: 'other' },
    } as Origin;
    const peerOrigin: Origin = {
      kind: 'peer',
      principal: { id: 'external:peer', labels: [] },
      evidence: 'shared_secret',
      via: 'module:deliv-probe',
      adapter: 'deliv-probe',
    };

    const liveChanges: FeedDelivery[] = [];
    const off = modCtx.deliveries!.onChange(ownerOrigin, (r) => liveChanges.push(r));
    cleanups.push(off);

    // ID-10 & owner-only checks on KernelContext.deliveries.
    await expect(modCtx.deliveries!.list(spoofOrigin)).rejects.toThrow(/refused origin/);
    await expect(modCtx.deliveries!.list(peerOrigin)).rejects.toThrow(/requires an owner origin/);
    expect(() => modCtx.deliveries!.onChange(spoofOrigin, () => undefined)).toThrow(/refused origin/);
    expect(() => modCtx.deliveries!.onChange(peerOrigin, () => undefined)).toThrow(/requires an owner origin/);

    const c1 = await w1.client();
    await c1.command({ type: 'input', sessionKey: 's:persist', input: { content: [{ type: 'text', text: 'go' }] }, mode: 'queue' });
    await until(() => cardBot1.sent.length === 1);
    await until(() => liveChanges.some((r) => r.status === 'sent'));

    const sentReceipt = liveChanges.find((r) => r.status === 'sent')!;
    expect(sentReceipt.target).toBe('card');
    expect(sentReceipt.providerMessageId).toBe(cardBot1.sent[0]!.providerMessageId);

    // Backend keys are forbidden on deliveries.list.
    const { c: backendClient } = await w1.backend('alpha');
    expect(await backendClient.exchange({ type: 'deliveries.list' })).toMatchObject({
      ok: false,
      error: { code: 'forbidden', detail: { reason: 'backend_key' } },
    });

    // CLI aio deliveries --json and human table formatting.
    const cliOut = await cli(['deliveries', '--socket', w1.config.socketPath, '--session', 's:persist', '--json']);
    expect(cliOut.code).toBe(0);
    const parsedCli = JSON.parse(cliOut.out) as { deliveries: FeedDelivery[] };
    expect(parsedCli.deliveries).toHaveLength(1);
    expect(parsedCli.deliveries[0]!.id).toBe(sentReceipt.id);
    expect(formatDeliveryLines(parsedCli)[0]).toContain('sent');

    const modListOk = await modCtx.deliveries!.list(ownerOrigin, { sessionKey: 's:persist' });
    expect(modListOk.ok).toBe(true);
    if (modListOk.ok) expect(modListOk.value.deliveries).toHaveLength(1);

    // Non-owner agent/system origins (even with an owner principal id) are refused (#FD-2).
    const agentSpoof: Origin = { kind: 'agent', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'device_only', via: 'session:x', adapter: 'agent' };
    expect(w1.gw.deliveriesList({}, agentSpoof)).toMatchObject({ ok: false, code: 'forbidden', detail: { reason: 'not_owner' } });

    // Resolve the request cleanly on w1, and persist open/sending notice rows in SQLite to verify restart reconciliation (#FD-2 #FD-5).
    await c1.command({ type: 'resolve', sessionKey: 's:persist', requestId: sentReceipt.requestId!, decision: { kind: 'allow_once' } });
    await asyncUntil(async () => (await c1.deliveriesList({ requestId: sentReceipt.requestId! })).deliveries[0]?.status === 'closed');
    w1.gw.records.db
      .prepare(
        `INSERT INTO feed_deliveries (id, item_key, kind, category, session_key, request_id, notice_seq, event_id, rule_id, target, channel, account, conversation_id, canonical_conversation_id, thread_id, provider_message_id, status, sent_at, closed_at, closed_where, error, meta_json)
         VALUES ('fd_notice_persist', 'notice:s:persist:finished:99', 'notice', 'finished', 's:persist', NULL, 99, 'ev-99', 'card', 'card', 'card-bot', 'default', 'user-alice', 'user-alice', NULL, 'm_notice_99', 'sent', ?, NULL, NULL, NULL, '{"title":"Done"}')`,
      )
      .run(Date.now());
    w1.gw.outbox.store.put({
      operationId: 'feed:fd_notice_sending_ok',
      sessionKey: 's:persist',
      route: { channel: 'card-bot', account: 'default', conversationId: 'chat-1' },
      status: 'delivered',
      attempts: 1,
      providerMessageId: 'm_notice_ok',
      providerConversationId: 'dm-card-alice',
    });
    w1.gw.records.db
      .prepare(
        `INSERT INTO feed_deliveries (id, item_key, kind, category, session_key, request_id, notice_seq, event_id, rule_id, target, channel, account, conversation_id, canonical_conversation_id, thread_id, provider_message_id, status, sent_at, closed_at, closed_where, error, meta_json)
         VALUES ('fd_notice_sending_ok', 'notice:s:persist:finished:100', 'notice', 'finished', 's:persist', NULL, 100, 'ev-100', 'card', 'card', 'card-bot', 'default', 'user-alice', NULL, NULL, NULL, 'sending', ?, NULL, NULL, NULL, '{}')`,
      )
      .run(Date.now());
    w1.gw.records.db
      .prepare(
        `INSERT INTO feed_deliveries (id, item_key, kind, category, session_key, request_id, notice_seq, event_id, rule_id, target, channel, account, conversation_id, canonical_conversation_id, thread_id, provider_message_id, status, sent_at, closed_at, closed_where, error, meta_json)
         VALUES ('fd_notice_sending_fail', 'notice:s:persist:finished:101', 'notice', 'finished', 's:persist', NULL, 101, 'ev-101', 'card', 'card', 'card-bot', 'default', 'user-alice', NULL, NULL, NULL, 'sending', ?, NULL, NULL, NULL, '{}')`,
      )
      .run(Date.now());
    await w1.stop();

    // Restart with fresh channel on same dir: receipts persist durably in SQLite (#FD-2).
    const cardBot2 = new FakeChannel('card-bot', CARD_EDIT_CAPS);
    const w2 = await startDaemon({
      dir,
      script,
      moreChannels: [cardBot2],
      moduleRegistry: registry,
      policy: {
        owners: ['fake:alice'],
        resolve: () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }),
      },
      raw,
    });
    const c2 = await w2.client();
    const afterRestartReq = await c2.deliveriesList({ requestId: sentReceipt.requestId! });
    expect(afterRestartReq.deliveries).toHaveLength(1);
    expect(afterRestartReq.deliveries[0]!.id).toBe(sentReceipt.id);
    expect(afterRestartReq.deliveries[0]!.status).toBe('closed');
    const afterRestartNotice = await c2.deliveriesList({ sessionKey: 's:persist' });
    expect(afterRestartNotice.deliveries.find((d) => d.id === 'fd_notice_persist')!.status).toBe('sent');
    const recoveredOk = afterRestartNotice.deliveries.find((d) => d.id === 'fd_notice_sending_ok')!;
    expect(recoveredOk.status).toBe('sent');
    expect(recoveredOk.providerMessageId).toBe('m_notice_ok');
    expect(afterRestartNotice.deliveries.find((d) => d.id === 'fd_notice_sending_fail')!.status).toBe('failed');
    expect(cardBot2.sent).toHaveLength(0); // never re-sent on restart

    // Non-owner socket client (no owner label / not in policy.owners) is refused with not_owner (#FD-2).
    const wNonOwner = await startDaemon({
      script,
      raw: { policy: { owners: ['fake:alice'] }, local: { principal: 'guest:bob', labels: [] } },
    });
    const nonOwnerClient = await wNonOwner.client();
    expect(await nonOwnerClient.exchange({ type: 'deliveries.list' })).toMatchObject({
      ok: false,
      error: { code: 'forbidden', detail: { reason: 'not_owner' } },
    });
  });

  it('resolves approvals and single-choice questions from buttonless and interactive channels with exact-once settlement, disambiguation, headless upgrade, and secret safety #FD-4 #RQ-1', async () => {
    const cardBot = new CanonicalFakeChannel('card-bot', CARD_EDIT_CAPS);
    cardBot.mapCanonical('user-alice', 'dm-card-alice');
    const textBot = new CanonicalFakeChannel('text-bot', NO_BUTTONS_NO_EDIT_CAPS);
    textBot.mapCanonical('user-alice', 'dm-text-alice');

    let qIdx = 0;
    const answersSeen: unknown[] = [];
    const script: FakeTurnScript = async (t) => {
      const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
      if (text.includes('ask-single-q')) {
        const id = `q-single-${++qIdx}`;
        t.emit({
          t: 'request.opened',
          requestId: id,
          kind: 'question',
          title: 'Pick environment',
          questions: [{ id: 'env', text: 'Pick environment', options: [{ label: 'staging' }, { label: 'prod' }] }],
          allowedDecisions: ['answer'],
          allowAlways: false,
          defaultDeny: false,
        });
        const d = await t.waitDecision(id);
        answersSeen.push(d);
        t.emit({ t: 'text.snapshot', text: `picked:${JSON.stringify(d)}`, final: true }, { audience: 'answer' });
        return;
      }
      if (text.includes('ask-secret-q')) {
        const id = `q-secret-${++qIdx}`;
        t.emit({
          t: 'request.opened',
          requestId: id,
          kind: 'question',
          title: 'Enter API key',
          questions: [{ id: 'key', text: 'Enter API key', secret: true }],
          allowedDecisions: ['answer'],
          allowAlways: false,
          defaultDeny: false,
        });
        const d = await t.waitDecision(id);
        answersSeen.push(d);
        t.emit({ t: 'text.snapshot', text: 'secret-done', final: true }, { audience: 'answer' });
        return;
      }
      const id = `ap-${++qIdx}`;
      t.emit({
        t: 'request.opened',
        requestId: id,
        kind: 'tool_approval',
        title: `Approve step ${qIdx}`,
        risk: { writes: true },
        allowedDecisions: ['allow_once', 'allow_session', 'deny'],
        allowAlways: true,
        defaultDeny: true,
      });
      const d = await t.waitDecision(id);
      answersSeen.push(d);
      t.emit({ t: 'text.snapshot', text: `dec:${d.kind}`, final: true }, { audience: 'answer' });
    };

    const w = await startDaemon({
      script,
      moreChannels: [cardBot, textBot],
      policy: {
        owners: ['fake:alice', 'card-bot:alice', 'text-bot:alice'],
        // Notice: returns ONLY ['fake:alice'] — expandOwnerResolver must expand to card-bot:alice & text-bot:alice!
        // And for questions, defaultPolicy denies headless questions (replyRoute === null) so resolveStep upgrades it!
        resolve: async (req) => {
          if (req.kind === 'question') return { kind: 'auto', decision: { kind: 'deny', message: 'No reachable person' } };
          return { kind: 'human', principals: ['fake:alice'], routes: [] };
        },
      },
      raw: {
        policy: { owners: ['fake:alice', 'card-bot:alice', 'text-bot:alice'] },
        feed: {
          routes: [
            { id: 'r-card', when: ['request'], to: { channel: 'card-bot', account: 'default', conversationId: 'user-alice' } },
            { id: 'r-text', when: ['request'], to: { channel: 'text-bot', account: 'default', conversationId: 'user-alice' } },
          ],
        },
      },
    });

    const c = await w.client();

    // 1. Headless owner question upgraded and answered via numbered plain-text reply "1" on buttonless channel (#FD-4).
    await w.chat.inject({ id: 'headless-q1', sender: { channelUserId: 'alice', evidence: 'platform_signed' }, conversation: { id: 'c1', kind: 'dm' }, replyRoute: null, text: 'ask-single-q' });
    await until(() => cardBot.sent.length === 1 && textBot.sent.length === 1);
    expect(textBot.sent[0]!.msg.text).toContain('1. staging');
    expect(textBot.sent[0]!.msg.text).toContain('2. prod');
    expect(textBot.sent[0]!.msg.channelData).toBeUndefined();

    // Non-owner trying to answer "1" in DM or quoting must be ignored and NOT leak status (#FD-4).
    const nonOwnerRes = await textBot.inject({
      id: 'in-mallory-1',
      sender: { channelUserId: 'mallory', evidence: 'platform_signed' },
      conversation: { id: 'dm-text-alice', kind: 'dm' },
      parentMessageId: textBot.sent[0]!.providerMessageId,
      text: '1',
    });
    expect(nonOwnerRes.accepted).toBe(true);
    expect(w.gw.hub.snapshot('fake:default:c1').pendingRequests).toHaveLength(1);
    // No "Already resolved" or leak reply sent to mallory.
    expect(textBot.sent).toHaveLength(1);

    // Owner sends bare "1" in canonical DM conversation 'dm-text-alice' (resolved via providerConversationId!).
    await textBot.inject({
      id: 'in-alice-q1',
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      conversation: { id: 'dm-text-alice', kind: 'dm' },
      text: '1',
    });
    await until(() => w.gw.hub.snapshot('fake:default:c1').pendingRequests.length === 0);
    expect(answersSeen[0]).toEqual({ kind: 'answer', answers: { env: 'staging' } });

    const q1Events = w.gw.hub.log.read('fake:default:c1', 0);
    const q1Resolved = q1Events.find((e) => e.body.t === 'request.resolved')!;
    expect(q1Resolved.body.t === 'request.resolved' && q1Resolved.body.by).toMatchObject({ kind: 'human', id: 'text-bot:alice', where: 'text-bot' });

    // Single-settlement (#RQ-1): clicking cardBot button afterwards is rejected and does NOT double-settle.
    const cardClickAfter = await cardBot.inject({
      id: 'click-late',
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      conversation: { id: 'dm-card-alice', kind: 'dm' },
      content: [{ type: 'event', name: 'action', data: { actionId: `req:q-single-1:deny` } }],
    });
    expect(cardClickAfter.accepted).toBe(true);
    expect(answersSeen).toHaveLength(1);

    // 2. Interactive button click resolves approval with ResolvedBy.where = 'card-bot' (#FD-4).
    await c.command({ type: 'input', sessionKey: 's:ap1', input: { content: [{ type: 'text', text: 'approve-1' }] }, mode: 'queue' });
    await until(() => cardBot.sent.length === 2 && textBot.sent.length === 3); // textBot.sent[1] was close follow-up of q1!
    const ap1Id = w.gw.hub.snapshot('s:ap1').pendingRequests[0]!.requestId;
    await cardBot.inject({
      id: 'click-ap1',
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      conversation: { id: 'dm-card-alice', kind: 'dm' },
      content: [{ type: 'event', name: 'action', data: { actionId: `req:${ap1Id}:allow_once` } }],
    });
    await until(() => w.gw.hub.snapshot('s:ap1').pendingRequests.length === 0);
    const ap1Resolved = w.gw.hub.log.read('s:ap1', 0).find((e) => e.body.t === 'request.resolved')!;
    expect(ap1Resolved.body.t === 'request.resolved' && ap1Resolved.body.by).toMatchObject({ kind: 'human', id: 'card-bot:alice', where: 'card-bot' });

    // 3. Multiple open requests in same DM: bare "1" disambiguates without guessing; "#2 1" resolves #2; quote-reply resolves #1 (#FD-4).
    await c.command({ type: 'input', sessionKey: 's:m1', input: { content: [{ type: 'text', text: 'm1' }] }, mode: 'queue' });
    await c.command({ type: 'input', sessionKey: 's:m2', input: { content: [{ type: 'text', text: 'm2' }] }, mode: 'queue' });
    await until(() => w.gw.hub.snapshot('s:m1').pendingRequests.length === 1 && w.gw.hub.snapshot('s:m2').pendingRequests.length === 1);
    await until(() => textBot.sent.filter((s) => s.msg.text.includes('Approve step')).length >= 3);

    const m1Msg = textBot.sent.find((s) => s.msg.text.includes('Approve step 3'))!;
    const beforeDisambig = textBot.sent.length;
    await textBot.inject({
      id: 'in-bare-ambig',
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      conversation: { id: 'dm-text-alice', kind: 'dm' },
      text: '1',
    });
    await until(() => textBot.sent.length === beforeDisambig + 1);
    expect(textBot.sent.at(-1)!.msg.text).toContain('Multiple open requests');
    expect(w.gw.hub.snapshot('s:m1').pendingRequests).toHaveLength(1);
    expect(w.gw.hub.snapshot('s:m2').pendingRequests).toHaveLength(1);

    // Explicit "#2 1" settles s:m2 (#FD-4).
    await textBot.inject({
      id: 'in-tag-2',
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      conversation: { id: 'dm-text-alice', kind: 'dm' },
      text: '#2 1',
    });
    await until(() => w.gw.hub.snapshot('s:m2').pendingRequests.length === 0);
    expect(w.gw.hub.snapshot('s:m1').pendingRequests).toHaveLength(1);

    // Quote-reply to m1Msg settles s:m1, and second quote-reply gets "Already resolved" (#FD-4).
    await textBot.inject({
      id: 'in-quote-1',
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      conversation: { id: 'dm-text-alice', kind: 'dm' },
      parentMessageId: m1Msg.providerMessageId,
      text: '1',
    });
    await until(() => w.gw.hub.snapshot('s:m1').pendingRequests.length === 0);

    const beforeAlready = textBot.sent.length;
    await textBot.inject({
      id: 'in-quote-again',
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      conversation: { id: 'dm-text-alice', kind: 'dm' },
      parentMessageId: m1Msg.providerMessageId,
      text: '1',
    });
    await until(() => textBot.sent.length > beforeAlready);
    expect(textBot.sent.some((s, idx) => idx >= beforeAlready && s.msg.text.includes('Already resolved'))).toBe(true);

    // 3b. Bare digit in a group chat is NOT intercepted as a DM reply (#FD-4); it dispatches as normal chat input.
    await c.command({ type: 'input', sessionKey: 's:grp-check', input: { content: [{ type: 'text', text: 'grp-check' }] }, mode: 'queue' });
    await until(() => w.gw.hub.snapshot('s:grp-check').pendingRequests.length === 1);
    const textCountBeforeGrp = textBot.sent.length;
    const grpInject = await textBot.inject({
      id: 'in-group-bare-1',
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      conversation: { id: 'group-room-1', kind: 'group' },
      text: '1',
    });
    expect(grpInject.action).not.toBe('resolve');
    await new Promise((r) => setTimeout(r, 30));
    expect(w.gw.hub.snapshot('s:grp-check').pendingRequests).toHaveLength(1);
    expect(textBot.sent.slice(textCountBeforeGrp).some((s) => s.msg.text.includes('Multiple open') || s.msg.text.includes('Invalid choice'))).toBe(false);
    const grpReqId = w.gw.hub.snapshot('s:grp-check').pendingRequests[0]!.requestId;
    await c.command({ type: 'resolve', sessionKey: 's:grp-check', requestId: grpReqId, decision: { kind: 'allow_once' } });
    // Also settle any turn opened by the group message itself so the DM stays clean for 3c.
    for (const sk of w.gw.hub.log.sessions()) {
      for (const req of w.gw.hub.snapshot(sk).pendingRequests) {
        await c.command({ type: 'resolve', sessionKey: sk, requestId: req.requestId, decision: { kind: 'allow_once' } });
      }
    }
    await asyncUntil(async () => (await c.deliveriesList({ requestId: grpReqId })).deliveries.every((d) => d.status === 'closed'));

    // 3c. Concurrent opens with sendDelayMs > 0 assign distinct shortNums (#1, #2) and "#2 1" resolves the second (#FD-4).
    textBot.sendDelayMs = 60;
    const textBeforeConc = textBot.sent.length;
    await Promise.all([
      c.command({ type: 'input', sessionKey: 's:conc-1', input: { content: [{ type: 'text', text: 'conc1' }] }, mode: 'queue' }),
      c.command({ type: 'input', sessionKey: 's:conc-2', input: { content: [{ type: 'text', text: 'conc2' }] }, mode: 'queue' }),
    ]);
    await until(() => textBot.sent.slice(textBeforeConc).filter((s) => s.msg.text.includes('Approve step')).length === 2);
    textBot.sendDelayMs = 0;
    const concSent = textBot.sent.slice(textBeforeConc).filter((s) => s.msg.text.includes('Approve step'));
    expect(concSent.some((s) => s.msg.text.includes('#2 '))).toBe(true);
    await textBot.inject({
      id: 'in-conc-tag-2',
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      conversation: { id: 'dm-text-alice', kind: 'dm' },
      text: '#2 1',
    });
    await until(() => w.gw.hub.snapshot('s:conc-1').pendingRequests.length + w.gw.hub.snapshot('s:conc-2').pendingRequests.length === 1);
    await textBot.inject({
      id: 'in-conc-rest',
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      conversation: { id: 'dm-text-alice', kind: 'dm' },
      text: '1',
    });
    await until(() => w.gw.hub.snapshot('s:conc-1').pendingRequests.length === 0 && w.gw.hub.snapshot('s:conc-2').pendingRequests.length === 0);

    // 4. Secret question sends read-only alert and never leaks answer on close (#FD-4).
    await w.chat.inject({ id: 'headless-secret-q', sender: { channelUserId: 'alice', evidence: 'platform_signed' }, conversation: { id: 'c-secret', kind: 'dm' }, replyRoute: null, text: 'ask-secret-q' });
    await until(() => textBot.sent.some((s) => s.msg.text.includes('Enter API key')));
    const secPrompt = textBot.sent.find((s) => s.msg.text.includes('Enter API key'))!;
    expect(secPrompt.msg.text).toContain('Answer in terminal or client.');
    const secReqId = w.gw.hub.snapshot('fake:default:c-secret').pendingRequests[0]!.requestId;
    await c.command({ type: 'resolve', sessionKey: 'fake:default:c-secret', requestId: secReqId, decision: { kind: 'answer', answers: { key: 'super-secret-api-key-999' } } });
    await until(() => w.gw.hub.snapshot('fake:default:c-secret').pendingRequests.length === 0);
    await asyncUntil(async () => {
      const rows = (await c.deliveriesList({ requestId: secReqId })).deliveries;
      return rows.length > 0 && rows.every((d) => d.status === 'closed');
    });
    expect(JSON.stringify(cardBot.sent)).not.toContain('super-secret-api-key-999');
    expect(JSON.stringify(textBot.sent)).not.toContain('super-secret-api-key-999');
  });

  it('closes receipts across surfaces, handles in-flight send/resolve race, and reconciles stale sent receipts on restart #FD-5', async () => {
    const dir = tmp();
    let releaseSend!: () => void;
    let sendStarted!: () => void;
    const holdSendOnce = new Promise<void>((r) => (releaseSend = r));
    const startedPromise = new Promise<void>((r) => (sendStarted = r));
    let shouldHold = true;

    const cardBot = new CanonicalFakeChannel('card-bot', CARD_EDIT_CAPS, async () => {
      if (shouldHold) {
        shouldHold = false;
        sendStarted();
        await holdSendOnce;
      }
    });
    const plainEditBot = new FakeChannel('plain-edit-bot', NO_BUTTONS_EDIT_CAPS);
    const plainNoEditBot = new FakeChannel('plain-ro-bot', NO_BUTTONS_NO_EDIT_CAPS);

    const script: FakeTurnScript = async (t) => {
      const id = `req-race-${t.turnId}`;
      t.emit({
        t: 'request.opened',
        requestId: id,
        kind: 'tool_approval',
        title: 'Race check',
        risk: {},
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      });
      await t.waitDecision(id);
      t.emit({ t: 'text.snapshot', text: 'done', final: true }, { audience: 'answer' });
    };

    const raw = {
      policy: { owners: ['fake:alice'] },
      feed: {
        routes: [
          { id: 'c1', when: ['request'], to: { channel: 'card-bot', account: 'default', conversationId: 'chat-1' } },
          { id: 'p1', when: ['request'], to: { channel: 'plain-edit-bot', account: 'default', conversationId: 'chat-2' } },
          { id: 'n1', when: ['request'], to: { channel: 'plain-ro-bot', account: 'default', conversationId: 'chat-3' } },
        ],
      },
    };

    const w1 = await startDaemon({
      dir,
      script,
      moreChannels: [cardBot, plainEditBot, plainNoEditBot],
      policy: { owners: ['fake:alice'], resolve: () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }) },
      raw,
    });
    const c1 = await w1.client();

    // 1. In-flight send/resolve race: settle request BEFORE cardBot.send() returns (#FD-5).
    await c1.command({ type: 'input', sessionKey: 's:race', input: { content: [{ type: 'text', text: 'go' }] }, mode: 'queue' });
    await startedPromise;
    await until(() => w1.gw.hub.snapshot('s:race').pendingRequests.length === 1);
    const raceReqId = w1.gw.hub.snapshot('s:race').pendingRequests[0]!.requestId;

    // Resolve via CLI/socket while cardBot.send is still blocked in flight!
    await c1.command({ type: 'resolve', sessionKey: 's:race', requestId: raceReqId, decision: { kind: 'allow_once' } });
    // plainEditBot & plainNoEditBot finish quickly and close; cardBot is still in flight.
    await until(() => plainEditBot.sent[0]?.edits.length === 1);
    expect(plainEditBot.sent[0]!.edits[0]!.text).toContain('[Resolved]');
    await until(() => plainNoEditBot.sent.length === 2);
    expect(plainNoEditBot.sent[1]!.msg.text).toContain('Resolved:');

    // Now release cardBot.send: race guard must immediately close cardBot receipt by editing actions away!
    releaseSend();
    await until(() => (cardBot.sent[0]?.edits.length ?? 0) === 1);
    expect(cardBot.sent[0]!.edits[0]!.actions).toBeUndefined();
    expect(cardBot.sent[0]!.edits[0]!.sections?.[0]?.text).toContain('Allowed once');

    const receipts = (await c1.deliveriesList({ requestId: raceReqId })).deliveries;
    expect(receipts).toHaveLength(3);
    expect(receipts.every((r) => r.status === 'closed')).toBe(true);

    // 2. Restart reconciliation: insert a stale 'sent' receipt for an already-settled request and restart (#FD-5).
    w1.gw.records.db
      .prepare(
        `INSERT INTO feed_deliveries (id, item_key, kind, category, session_key, request_id, notice_seq, event_id, rule_id, target, channel, account, conversation_id, canonical_conversation_id, thread_id, provider_message_id, status, sent_at, closed_at, closed_where, error, meta_json)
         VALUES ('fd_stale_1', 'req:s:race/stale', 'request', 'approval', 's:race', ?, NULL, NULL, 'c1', 'card-bot', 'card-bot', 'default', 'chat-1', 'chat-1', NULL, 'm1', 'sent', ?, NULL, NULL, NULL, '{"title":"Stale ask","isCard":true}')`,
      )
      .run(raceReqId, Date.now() - 1000);
    await w1.stop();

    const cardBot2 = new FakeChannel('card-bot', CARD_EDIT_CAPS);
    // Pre-populate FakeChannel with 'm_stale' so edit('m_stale') succeeds cleanly on restart.
    await cardBot2.send({ channel: 'card-bot', account: 'default', conversationId: 'chat-1' }, { text: 'Stale ask', actions: [{ id: 'req:x:deny', label: 'Deny' }] }, { operationId: 'seed-stale' });

    const w2 = await startDaemon({
      dir,
      script,
      moreChannels: [cardBot2, new FakeChannel('plain-edit-bot', NO_BUTTONS_EDIT_CAPS), new FakeChannel('plain-ro-bot', NO_BUTTONS_NO_EDIT_CAPS)],
      policy: { owners: ['fake:alice'], resolve: () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }) },
      raw,
    });
    const c2 = await w2.client();
    await asyncUntil(async () => (await c2.deliveriesList({ itemKey: 'req:s:race/stale' })).deliveries[0]?.status === 'closed');
    expect(cardBot2.sent[0]!.edits).toHaveLength(1);
    expect(cardBot2.sent[0]!.edits[0]!.actions).toBeUndefined();
  });

  it('handles buttonless active-turn non-suppression, model escalate owner expansion, canonical dedup, LarkBotAdapter process=off close-edit, and boot notice buffering #FD-1 #FD-4 #FD-5', async () => {
    const lark = new FakeLark();
    const larkAdapter = new LarkBotAdapter(
      { appId: 'cli_x', appSecret: 's', domain: 'lark', process: 'off', editMinIntervalMs: 0 },
      { deps: lark.deps },
    );
    const plainActiveBot = new FakeChannel('plain-active', NO_BUTTONS_EDIT_CAPS);
    const canonBot = new CanonicalFakeChannel('canon-bot', CARD_EDIT_CAPS);
    canonBot.mapCanonical('user-alice', 'dm-canon-alice');

    const script: FakeTurnScript = async (t) => {
      const id = `req-edge-${t.turnId}`;
      t.emit({
        t: 'request.opened',
        requestId: id,
        kind: 'tool_approval',
        title: 'Edge check',
        risk: {},
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      });
      await t.waitDecision(id);
      t.emit({ t: 'text.snapshot', text: 'done', final: true }, { audience: 'answer' });
    };

    const w = await startDaemon({
      script,
      moreChannels: [plainActiveBot, canonBot],
      gateway: {},
      policy: {
        owners: ['fake:alice', 'plain-active:alice', 'lark-bot:alice'],
        identify: async (a) => {
          if (a.channelUserId === 'alice') return { kind: 'human', principal: { id: `${a.channel}:alice`, labels: ['owner'] } };
          return { kind: 'human', principal: null };
        },
        // Model resolver with escalate carrying only ['fake:alice'] — expandOwnerResolver must expand r.escalate!
        resolve: async () => ({
          kind: 'model',
          model: 'fast-reviewer',
          escalate: { kind: 'human', principals: ['fake:alice'], routes: [] },
        }),
      },
      raw: {
        policy: { owners: ['fake:alice', 'plain-active:alice', 'lark-bot:alice'] },
        bindings: [
          { id: 'plain-alice', match: { channel: 'plain-active', principal: 'plain-active:alice' }, on: 'dispatch', agent: 'default', session: { key: 's:plain-active' } },
        ],
        feed: {
          routes: [
            { id: 'plain-r', when: ['request'], to: { channel: 'plain-active', account: 'default', conversationId: 'chat-plain' } },
            // Rule 1 uses alias 'user-alice', Rule 2 uses canonical 'dm-canon-alice' — second request must dedup!
            { id: 'canon-alias', when: ['request'], to: { channel: 'canon-bot', account: 'default', conversationId: 'user-alice' } },
            { id: 'canon-direct', when: ['request'], to: { channel: 'canon-bot', account: 'default', conversationId: 'dm-canon-alice' } },
          ],
        },
      },
    });
    const c = await w.client();

    // 1. Active turn on buttonless channel matching feed.routes must NOT be suppressed as mirrored (#FD-1 #FD-4),
    //    and model resolver r.escalate must be expanded so plain-active:alice can resolve via "1"!
    await plainActiveBot.inject({
      id: 'in-plain-active-1',
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      conversation: { id: 'chat-plain', kind: 'dm' },
      text: 'start-turn',
    });
    await until(() => plainActiveBot.sent.some((s) => s.msg.text.includes('1. Allow once')));
    await until(() => canonBot.sent.length >= 1);
    const receipts1 = (await c.deliveriesList({ sessionKey: 's:plain-active' })).deliveries;
    const plainRec = receipts1.find((d) => d.channel === 'plain-active')!;
    expect(plainRec.providerMessageId).toBeTruthy();

    await plainActiveBot.inject({
      id: 'in-plain-reply-1',
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      conversation: { id: 'chat-plain', kind: 'dm' },
      text: '1',
    });
    await until(() => w.gw.hub.snapshot('s:plain-active').pendingRequests.length === 0);
    await asyncUntil(async () => (await c.deliveriesList({ sessionKey: 's:plain-active' })).deliveries.every((d) => d.status === 'closed'));

    // 2. Canonical dedup across rules after 'user-alice' -> 'dm-canon-alice' is learned (#FD-1).
    const canonBefore = canonBot.sent.length;
    await c.command({ type: 'input', sessionKey: 's:canon-2', input: { content: [{ type: 'text', text: 'go' }] }, mode: 'queue' });
    await until(() => canonBot.sent.length === canonBefore + 1);
    await new Promise((r) => setTimeout(r, 30));
    expect(canonBot.sent.length).toBe(canonBefore + 1);
    const req2 = w.gw.hub.snapshot('s:canon-2').pendingRequests[0]!.requestId;
    await c.command({ type: 'resolve', sessionKey: 's:canon-2', requestId: req2, decision: { kind: 'deny' } });

    // 3. Real LarkBotAdapter under process: 'off' does not corrupt close-edit to "处理中…" (#FD-5).
    const larkRoute: ReplyRoute = { channel: 'lark-bot', account: 'default', conversationId: 'oc_feed' };
    const sentLark = await larkAdapter.send(
      larkRoute,
      {
        text: 'Approval needed: Deploy',
        sections: [{ kind: 'footer', text: 'main (s:1)' }],
        actions: [{ id: 'req:r1:allow_once', label: 'Allow once', style: 'primary' }],
      },
      { operationId: 'fd-lark-open' },
    );
    await larkAdapter.edit(
      larkRoute,
      sentLark.providerMessageId!,
      {
        text: 'Deploy — Allowed once (via local)',
        sections: [
          { kind: 'body', text: 'Deploy — Allowed once (via local)' },
          { kind: 'footer', text: 'main (s:1)' },
        ],
      },
      { operationId: 'fd-lark-close', sequence: Date.now() },
    );
    expect(lark.messages[0]!.patches[0]).toContain('Allowed once');
    expect(lark.messages[0]!.patches[0]).not.toContain('处理中');
  });

  it('buffers boot-time notices before start() and resolves env: variables in feed.routes #FD-1', async () => {
    const noticeBot = new FakeChannel('notice-bot', CARD_EDIT_CAPS);
    const dir = tmp();
    const raw = {
      dataDir: dir,
      cwd: join(dir, 'work'),
      policy: { owners: ['fake:alice'] },
      local: { principal: 'me' },
      feed: {
        routes: [
          {
            id: 'env-route',
            when: ['letter'],
            to: { channel: 'notice-bot', account: 'env:NB_ACCT', conversationId: 'env:NB_CONV', threadId: 'env:NB_THREAD' },
          },
        ],
      },
    };
    const cfg = resolveConfig(raw, {
      env: { NB_ACCT: 'default', NB_CONV: 'conv-from-env', NB_THREAD: 'th-from-env' },
      baseDir: dir,
      cwd: dir,
    });
    expect(cfg.feed?.routes[0]?.to).toEqual({
      channel: 'notice-bot',
      account: 'default',
      conversationId: 'conv-from-env',
      threadId: 'th-from-env',
    });

    const w = await startDaemon({
      dir,
      moreChannels: [noticeBot],
      raw: {
        policy: { owners: ['fake:alice'] },
        feed: { routes: [{ id: 'boot-n', when: ['letter'], to: { channel: 'notice-bot', account: 'default', conversationId: 'conv-boot' } }] },
      },
    });
    const c = await w.client();
    await c.tell({ target: 'owner', line: 'Booted cleanly', from: 's:boot' });
    await until(() => noticeBot.sent.length === 1);
    expect(noticeBot.sent[0]!.msg.text).toContain('Booted cleanly');

    // Direct FeedDeliverer test: boot notices emitted before start() (when channelFor is not ready) buffer and flush on start(),
    // and matchTextReply scopes openInConv / byQuote by threadId (#FD-1 #FD-4).
    const db = new DatabaseSync(':memory:');
    let channelReady = false;
    const bootChannel = new FakeChannel('boot-ch', NO_BUTTONS_NO_EDIT_CAPS);
    const outbox = new Outbox();
    const hub = new Hub(new MemorySessionLog());
    const pendingSet = new Set<string>();
    const fd = new FeedDeliverer({
      db,
      rules: [
        { id: 'r-boot', when: ['letter'], to: { channel: 'boot-ch', account: 'default', conversationId: 'dm-1' }, enabled: true },
        { id: 'r-main', when: ['request'], agents: ['main'], to: { channel: 'boot-ch', account: 'default', conversationId: 'dm-1' }, enabled: true },
        { id: 'r-thread', when: ['request'], agents: ['th'], to: { channel: 'boot-ch', account: 'default', conversationId: 'dm-1', threadId: 'th-1' }, enabled: true },
      ],
      owners: () => ['boot-ch:alice'],
      ownerRoute: () => null,
      hub,
      hasPendingRequest: (sk, rid) => pendingSet.has(`${sk}/${rid}`),
      resolveRequest: async (sk, rid) => {
        pendingSet.delete(`${sk}/${rid}`);
        return { ok: true };
      },
      isOwnerObservedSession: () => false,
      agentOf: (sk) => (sk === 's:th' ? 'th' : 'main'),
      channelFor: (r) => (channelReady && r.channel === 'boot-ch' ? { adapter: bootChannel, account: 'default' } : undefined),
      configuredAccounts: () => ['default'],
      outbox,
      waits: { dispatcher: { registry: { get: () => undefined } }, routeOf: () => undefined } as unknown as ConstructorParameters<typeof FeedDeliverer>[0]['waits'],
      turnNoticeAfterMs: () => 0,
      log: () => {},
    });
    fd.onOwnerNotice({
      seq: 1,
      eventId: 'boot-ev-1',
      wait: null,
      at: Date.now(),
      event: 'notice',
      final: false,
      block: { event: 'notice', code: 'tell', text: 'Dangling run settled', target: 'owner' },
    });
    expect(bootChannel.sent).toHaveLength(0);
    channelReady = true;
    fd.start();
    await until(() => bootChannel.sent.length === 1);
    expect(bootChannel.sent[0]!.msg.text).toContain('Dangling run settled');

    // Open one request in main chat (no thread) and one in th-1: bare "1" in main DM settles only main chat without colliding with th-1.
    pendingSet.add('s:main/req-main');
    pendingSet.add('s:th/req-th');
    fd.onRequestOpened('s:main', {
      requestId: 'req-main',
      kind: 'tool_approval',
      title: 'Main request',
      risk: {},
      allowedDecisions: ['allow_once', 'deny'],
      allowAlways: false,
      defaultDeny: true,
      resolver: { kind: 'human', principals: ['boot-ch:alice'], routes: [] },
    });
    fd.onRequestOpened('s:th', {
      requestId: 'req-th',
      kind: 'tool_approval',
      title: 'Thread request',
      risk: {},
      allowedDecisions: ['allow_once', 'deny'],
      allowAlways: false,
      defaultDeny: true,
      resolver: { kind: 'human', principals: ['boot-ch:alice'], routes: [] },
    });
    await until(() => bootChannel.sent.length === 3);
    const mainRes = await fd.matchTextReply({
      env: fakeEnvelope({
        id: 'm-main',
        channel: 'boot-ch',
        account: 'default',
        conversation: { id: 'dm-1', kind: 'dm' },
        sender: { channelUserId: 'alice', evidence: 'platform_signed' },
        text: '1',
      }),
      origin: { kind: 'human', principal: { id: 'boot-ch:alice', labels: ['owner'] }, evidence: 'platform_signed', via: 'boot-ch', adapter: 'boot-ch' },
    });
    expect(mainRes?.sessionKey).toBe('s:main');
    expect(pendingSet.has('s:main/req-main')).toBe(false);
    expect(pendingSet.has('s:th/req-th')).toBe(true);
    await fd.stop();
  });

  it('upgrades restricted headless owner approvals when a matching feed rule is running, without overriding non-owners or host denials #FD-4', async () => {
    const db = new DatabaseSync(':memory:');
    const hub = new Hub(new MemorySessionLog());
    const outbox = new Outbox({ hub });
    const ch = new FakeChannel('bot-a', { ...defaultChannelCaps, buttons: true, edit: true });
    const fd = new FeedDeliverer({
      db,
      outbox,
      rules: [{ id: 'r-app', when: ['approval'], to: { channel: 'bot-a', account: 'default', conversationId: 'c_owner' }, label: 'bot-a', enabled: true }],
      owners: () => ['local:owner', 'bot-a:alice'],
      ownerRoute: () => null,
      channelFor: (r) => (r.channel === 'bot-a' ? { adapter: ch, account: 'default' } : undefined),
      configuredAccounts: () => ['default'],
      agentOfSession: () => 'main',
      snapshot: () => ({ pendingRequests: [], turn: null }) as any,
      hasPendingRequest: () => false,
      laneFor: async () => undefined,
      waitsRouteFor: () => null,
      log: () => undefined,
    });
    fd.start();

    const approvalReq = {
      t: 'request.opened' as const,
      requestId: 'req-app-1',
      kind: 'tool_approval' as const,
      title: 'Run shell command',
      risk: {},
      allowedDecisions: ['allow_once', 'deny'] as const,
      allowAlways: false,
      defaultDeny: true,
    };
    const localDeny = { kind: 'auto' as const, decision: { kind: 'deny' as const, message: 'not allowed in restricted profile' } };
    const ownerCtx = {
      sessionKey: 's:restricted',
      turnId: 't1',
      run: { harness: 'h', model: 'm', profile: 'restricted' as const },
      inputs: [{ inputId: 'i1', origin: { kind: 'human' as const, principal: { id: 'local:owner', labels: ['owner'] }, evidence: 'local' as const }, content: [{ type: 'text' as const, text: 'hi' }], replyRoute: null }],
      replyRoute: null,
      deliveries: [],
    };

    const upgraded = fd.resolveStep(approvalReq as any, ownerCtx as any, localDeny);
    expect(upgraded.kind).toBe('human');
    if (upgraded.kind === 'human') {
      expect(upgraded.principals).toEqual(expect.arrayContaining(['local:owner', 'bot-a:alice']));
    }

    // Explicit host denial must never be overridden.
    const hostDenied = fd.resolveStep(approvalReq as any, ownerCtx as any, localDeny, { hostDenied: true });
    expect(hostDenied).toEqual(localDeny);

    // Non-owner peer turn must never be upgraded.
    const peerCtx = {
      ...ownerCtx,
      inputs: [{ inputId: 'i2', origin: { kind: 'peer' as const, principal: { id: 'external:peer', labels: [] }, evidence: 'none' as const }, content: [{ type: 'text' as const, text: 'hi' }], replyRoute: null }],
    };
    const peerRes = fd.resolveStep(approvalReq as any, peerCtx as any, localDeny);
    expect(peerRes).toEqual(localDeny);

    await fd.stop();
  });

  it('never suppresses delivery_uncertain/turn_cut as mirrored, backfills wait_notices on start(), tags suppressUncertainNotice, and reconciles replayed sending rows #DL-1 #DL-2 #FD-5', async () => {
    const db = new DatabaseSync(':memory:');
    const log = new MemorySessionLog();
    const hub = new Hub(log);
    const store = new MemoryOutboxStore();
    const outbox = new Outbox({ hub, store, sleep: async () => {} });
    const ownerDmCh = new FakeChannel('dm-bot', NO_BUTTONS_NO_EDIT_CAPS);

    // Put an active turn running on the exact same owner DM route to verify anti-mirror suppression.
    const dmRoute = { channel: 'dm-bot', account: 'default', conversationId: 'dm-owner' };
    hub.append('s:active', {
      ts: Date.now(),
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: { t: 'turn.started', turnId: 't-active', inputIds: [], replyRoute: dmRoute },
    });

    // Seed wait_notices with wait-free delivery_uncertain and turn_cut rows (simulating a crash between addOwnerNotice and FeedDeliverer.start()).
    const waitReg = new WaitRegistry({ db });
    waitReg.putNotice('dm-bot:alice', 'delivery_uncertain:op-lost-1', {
      code: 'delivery_uncertain',
      text: 'A message to mail/default (c1) may not have arrived. Preview: hello',
      target: 's:active',
    }, 's:active');
    waitReg.putNotice('dm-bot:alice', 'turn_cut:t-prev', {
      code: 'turn_cut',
      text: 'Turn t-prev was interrupted by a restart.',
      target: 's:active',
    }, 's:active');
    const dispatcher = new WaitDispatcher({ registry: waitReg, log, onEvent: (fn) => hub.onEvent(fn), agentOf: () => 'main', ended: () => undefined });

    // Capture in-flight marks written by outbox during feed sends to assert suppressUncertainNotice: true.
    const seenMarks: Array<{ opId: string; kind?: string; suppress?: boolean }> = [];
    const origBegin = store.begin.bind(store);
    store.begin = (rec) => {
      seenMarks.push({ opId: rec.operationId, kind: rec.kind, suppress: rec.suppressUncertainNotice });
      origBegin(rec);
    };

    const makeFd = () =>
      new FeedDeliverer({
        db,
        rules: [
          { id: 'r-owner', when: ['request', 'failed', 'letter', 'finished'], to: { channel: 'dm-bot', account: 'default', conversationId: 'dm-owner' }, enabled: true },
        ],
        owners: () => ['dm-bot:alice'],
        ownerRoute: () => dmRoute,
        hub,
        hasPendingRequest: () => false,
        resolveRequest: async () => ({ ok: true }),
        isOwnerObservedSession: () => false,
        agentOf: () => 'main',
        channelFor: (r) => (r.channel === 'dm-bot' && r.account === 'default' ? { adapter: ownerDmCh, account: 'default' } : undefined),
        configuredAccounts: () => ['default'],
        outbox,
        waits: { dispatcher, routeOf: () => undefined } as unknown as ConstructorParameters<typeof FeedDeliverer>[0]['waits'],
        turnNoticeAfterMs: () => 0,
        log: () => {},
      });

    // Seed two 'sending' feed_deliveries rows: one whose outbox replay succeeded ('delivered'), one settled 'unknown'.
    const fdInit = makeFd();
    db.prepare(`
      INSERT INTO feed_deliveries (id, item_key, kind, category, session_key, rule_id, target, channel, account, conversation_id, status, sent_at)
      VALUES
        ('fd_replayed', 'notice:notice|prev-1', 'notice', 'failed', 's:1', 'r-owner', 'dm-bot', 'dm-bot', 'default', 'dm-owner', 'sending', ?),
        ('fd_unknown',  'notice:notice|prev-2', 'notice', 'failed', 's:1', 'r-owner', 'dm-bot', 'dm-bot', 'default', 'dm-owner', 'sending', ?)
    `).run(Date.now(), Date.now());
    store.put({ operationId: 'feed:fd_replayed', sessionKey: 's:1', route: dmRoute, status: 'delivered', attempts: 2, providerMessageId: 'pm-replayed' });
    store.put({ operationId: 'feed:fd_unknown', sessionKey: 's:1', route: dmRoute, status: 'unknown', attempts: 1, error: 'not resent' });

    fdInit.start();
    await until(() => ownerDmCh.sent.length === 2);

    // 1. Reconciled sending rows against outbox.get(opId)
    const rowReplayed = db.prepare("SELECT status, provider_message_id FROM feed_deliveries WHERE id = 'fd_replayed'").get() as { status: string; provider_message_id: string | null };
    const rowUnknown = db.prepare("SELECT status, error FROM feed_deliveries WHERE id = 'fd_unknown'").get() as { status: string; error: string | null };
    expect(rowReplayed).toEqual({ status: 'sent', provider_message_id: 'pm-replayed' });
    expect(rowUnknown).toEqual({ status: 'failed', error: 'not resent' });

    // 2. Both backfilled notices reached owner DM (NOT suppressed as mirrored: true despite active turn on dmRoute)
    const texts = ownerDmCh.sent.map((m) => m.msg.text);
    expect(texts.some((t) => t.includes('may not have arrived'))).toBe(true);
    expect(texts.some((t) => t.includes('Turn t-prev was interrupted'))).toBe(true);

    // 3. delivery_uncertain feed send carried kind: 'notice' and suppressUncertainNotice: true
    const uncertainRow = db.prepare("SELECT id FROM feed_deliveries WHERE event_id = 'delivery_uncertain:op-lost-1'").get() as { id: string };
    const uncertainMark = seenMarks.find((m) => m.opId === `feed:${uncertainRow.id}`);
    expect(uncertainMark).toEqual({ opId: `feed:${uncertainRow.id}`, kind: 'notice', suppress: true });
    await fdInit.stop();

    // 4. Starting a second FeedDeliverer over the same DB does not duplicate the backfilled notices.
    const fd2 = makeFd();
    fd2.start();
    await new Promise((r) => setTimeout(r, 50));
    expect(ownerDmCh.sent).toHaveLength(2);
    await fd2.stop();
  });

  it('closes withdrawn receipts with [Withdrawn] and reason on card, editable plain, and non-editable channels, while keeping hydrated adoptable receipts open #FD-5 #RS-7', async () => {
    const db = new DatabaseSync(':memory:');
    const log = new MemorySessionLog();
    const hub = new Hub(log);
    const outbox = new Outbox(new MemoryOutboxStore(), hub);
    const cardCh = new FakeChannel('card-bot', CARD_EDIT_CAPS);
    const plainEditCh = new FakeChannel('plain-edit', NO_BUTTONS_EDIT_CAPS);
    const plainNoEditCh = new FakeChannel('plain-ro', NO_BUTTONS_NO_EDIT_CAPS);
    const pending = new Set<string>(['s:adopt/r_live', 's:dead/r_gone']);

    const makeFd = () =>
      new FeedDeliverer({
        db,
        rules: [
          { id: 'c1', enabled: true, when: ['request'], to: { channel: 'card-bot', account: 'default', conversationId: 'chat-c' } },
          { id: 'p1', enabled: true, when: ['request'], to: { channel: 'plain-edit', account: 'default', conversationId: 'chat-p' } },
          { id: 'n1', enabled: true, when: ['request'], to: { channel: 'plain-ro', account: 'default', conversationId: 'chat-n' } },
        ],
        owners: () => ['owner:alice'],
        ownerRoute: () => null,
        hub,
        hasPendingRequest: (sk, rid) => pending.has(`${sk}/${rid}`),
        resolveRequest: async () => ({ ok: true }),
        isOwnerObservedSession: () => false,
        agentOf: () => 'dev',
        channelFor: (r) => {
          if (r.channel === 'card-bot') return { adapter: cardCh, account: 'default' };
          if (r.channel === 'plain-edit') return { adapter: plainEditCh, account: 'default' };
          if (r.channel === 'plain-ro') return { adapter: plainNoEditCh, account: 'default' };
          return undefined;
        },
        configuredAccounts: () => ['default'],
        outbox,
        waits: { dispatcher: { registry: { db, get: () => undefined } }, routeOf: () => undefined } as never,
        turnNoticeAfterMs: () => 0,
        log: () => {},
      });

    const fd1 = makeFd();
    fd1.start();
    const mkReq = (requestId: string, title: string): BodyOf<'request.opened'> => ({
      t: 'request.opened',
      requestId,
      kind: 'tool_approval',
      title,
      risk: {},
      allowedDecisions: ['allow_once', 'deny'],
      allowAlways: false,
      defaultDeny: true,
      resolver: { kind: 'human', principals: ['owner:alice'], routes: [] },
    });
    fd1.onRequestOpened('s:adopt', mkReq('r_live', 'Keep alive'), { openedAt: Date.now() });
    fd1.onRequestOpened('s:dead', mkReq('r_gone', 'Run build'), { openedAt: Date.now() });
    await until(() => cardCh.sent.length === 2 && plainEditCh.sent.length === 2 && plainNoEditCh.sent.length === 2);
    await fd1.stop();

    // Simulate restart: s:adopt/r_live is hydrated & still pending; s:dead/r_gone was withdrawn with host_restarted.
    pending.delete('s:dead/r_gone');
    hub.append('s:dead', {
      ts: Date.now(),
      level: 'primary',
      audience: 'approval',
      durability: 'durable',
      body: { t: 'request.resolved', requestId: 'r_gone', decision: null, by: 'runtime_cancelled', reason: 'host_restarted' },
    });

    const fd2 = makeFd();
    fd2.start();
    await until(() => cardCh.sent[1]!.edits.length === 1 && plainEditCh.sent[1]!.edits.length === 1 && plainNoEditCh.sent.length === 3);

    // Hydrated adoptable receipt stayed 'sent' with zero edits.
    expect(cardCh.sent[0]!.edits).toHaveLength(0);
    expect(plainEditCh.sent[0]!.edits).toHaveLength(0);
    const liveRows = db.prepare("SELECT status FROM feed_deliveries WHERE request_id = 'r_live'").all() as { status: string }[];
    expect(liveRows.every((r) => r.status === 'sent')).toBe(true);

    // Withdrawn receipts closed with [Withdrawn] + reason, never Answered/Denied/Resolved.
    const cardEditText = cardCh.sent[1]!.edits[0]!.text;
    const plainEditText = plainEditCh.sent[1]!.edits[0]!.text;
    const followUpText = plainNoEditCh.sent[2]!.msg.text;
    expect(cardEditText).toContain('[Withdrawn]');
    expect(cardEditText).toContain('Withdrawn (host restarted)');
    expect(cardEditText).not.toMatch(/Resolved|Answered|Denied/);
    expect(plainEditText).toContain('[Withdrawn]');
    expect(plainEditText).toContain('Withdrawn (host restarted)');
    expect(plainEditText).not.toMatch(/Resolved|Answered|Denied/);
    expect(followUpText).toContain('Withdrawn:');
    expect(followUpText).toContain('Withdrawn (host restarted)');
    expect(followUpText).not.toMatch(/Resolved|Answered|Denied/);
    const goneRows = db.prepare("SELECT status, closed_where FROM feed_deliveries WHERE request_id = 'r_gone'").all() as { status: string; closed_where: string }[];
    expect(goneRows).toHaveLength(3);
    expect(goneRows.every((r) => r.status === 'closed' && r.closed_where === 'runtime_cancelled')).toBe(true);
    await fd2.stop();
  });

  it('delivers and tracks a reused requestId in turn 2 without deduping against turn 1 or closing it with turn 1 cached outcome #FD-5 #RQ-1', async () => {
    const db = new DatabaseSync(':memory:');
    const log = new MemorySessionLog();
    const hub = new Hub(log);
    const outbox = new Outbox(new MemoryOutboxStore(), hub);
    const cardCh = new FakeChannel('card-bot', CARD_EDIT_CAPS);
    let pendingTurn: string | undefined = 't1';

    const fd = new FeedDeliverer({
      db,
      rules: [{ id: 'c1', enabled: true, when: ['request'], to: { channel: 'card-bot', account: 'default', conversationId: 'chat-c' } }],
      owners: () => ['owner:alice'],
      ownerRoute: () => null,
      hub,
      hasPendingRequest: (sk, rid) => sk === 's:reuse' && rid === '1' && pendingTurn !== undefined,
      resolveRequest: async () => ({ ok: true }),
      isOwnerObservedSession: () => false,
      agentOf: () => 'dev',
      channelFor: (r) => (r.channel === 'card-bot' ? { adapter: cardCh, account: 'default' } : undefined),
      configuredAccounts: () => ['default'],
      outbox,
      waits: { dispatcher: { registry: { db, get: () => undefined } }, routeOf: () => undefined } as never,
      turnNoticeAfterMs: () => 0,
      log: () => {},
    });

    fd.start();
    const mkReq = (title: string): BodyOf<'request.opened'> => ({
      t: 'request.opened',
      requestId: '1',
      kind: 'tool_approval',
      title,
      risk: {},
      allowedDecisions: ['allow_once', 'deny'],
      allowAlways: false,
      defaultDeny: true,
      resolver: { kind: 'human', principals: ['owner:alice'], routes: [] },
    });

    // Turn 1 opens and resolves requestId "1".
    hub.append('s:reuse', { ts: 1, turnId: 't1', level: 'primary', audience: 'approval', durability: 'durable', body: mkReq('Turn 1 ls') });
    fd.onRequestOpened('s:reuse', mkReq('Turn 1 ls'), { openedAt: 1, turnId: 't1' });
    await until(() => cardCh.sent.length === 1);
    pendingTurn = undefined;
    hub.append('s:reuse', { ts: 2, turnId: 't1', level: 'primary', audience: 'approval', durability: 'durable', body: { t: 'request.resolved', requestId: '1', decision: { kind: 'allow_once' }, by: { kind: 'human', id: 'owner:alice' } } });
    fd.onRequestResolved('s:reuse', '1', { kind: 'allow_once' }, { kind: 'human', id: 'owner:alice' }, undefined, 't1');
    await until(() => cardCh.sent[0]!.edits.length === 1);

    // Turn 2 opens a different request with the SAME requestId "1": must deliver a second card and keep it open!
    pendingTurn = 't2';
    hub.append('s:reuse', { ts: 3, turnId: 't2', level: 'primary', audience: 'approval', durability: 'durable', body: mkReq('Turn 2 deploy') });
    fd.onRequestOpened('s:reuse', mkReq('Turn 2 deploy'), { openedAt: 3, turnId: 't2' });
    await until(() => cardCh.sent.length === 2);
    await new Promise((r) => setTimeout(r, 40));

    expect(cardCh.sent[1]!.edits).toHaveLength(0);
    const rows = db.prepare("SELECT status FROM feed_deliveries WHERE session_key = 's:reuse' AND request_id = '1' ORDER BY sent_at ASC").all() as { status: string }[];
    expect(rows).toEqual([{ status: 'closed' }, { status: 'sent' }]);
    await fd.stop();
  });

  it('supports push: immediate vs push: on_reminder, remindAfterMs: [] headless guard, bare "1" DM reply after 2 reminders, quoted expired reply, !caps.edit close dedup in onRequestResolved and reconcileOpenRequests, and notice routing under when: [request] #FD-1 #FD-3 #FD-4 #FD-5 #RQ-7', async () => {
    const db = new DatabaseSync(':memory:');
    const log = new MemorySessionLog();
    const hub = new Hub(log);
    const outbox = new Outbox(new MemoryOutboxStore(), hub);
    const waitStore = new RequestWaitStore({ db });
    const waitReg = new WaitRegistry({ db });
    const dispatcher = new WaitDispatcher({
      registry: waitReg,
      log,
      onEvent: (fn) => hub.onEvent(fn),
      agentOf: () => 'main',
      ended: () => undefined,
    });

    const immCh = new FakeChannel('imm-bot', CARD_EDIT_CAPS);
    const quietDmCh = new FakeChannel('quiet-dm', NO_BUTTONS_NO_EDIT_CAPS);
    const pending = new Set<string>(['s:w/r1']);
    const resolvedCalls: Array<{ sk: string; rid: string; decision: unknown }> = [];
    const logs: Array<{ level: string; msg: string }> = [];

    // Active turn running on quiet-dm to verify anti-mirror suppression for request.expired_parked / request.default_assumed notices.
    const quietRoute: ReplyRoute = { channel: 'quiet-dm', account: 'default', conversationId: 'dm-owner' };
    hub.append('s:w', {
      ts: 100,
      turnId: 't1',
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: { t: 'turn.started', turnId: 't1', inputIds: [], replyRoute: quietRoute },
    });

    const mkReq = (requestId: string, title: string, kind: 'tool_approval' | 'question' = 'tool_approval'): BodyOf<'request.opened'> => ({
      t: 'request.opened',
      requestId,
      kind,
      title,
      risk: kind === 'tool_approval' ? { writes: true, elevated: true } : {},
      allowedDecisions: kind === 'question' ? ['answer', 'deny'] : ['allow_once', 'deny'],
      allowAlways: false,
      defaultDeny: kind === 'tool_approval',
      resolver: { kind: 'human', principals: ['quiet-dm:alice'], routes: [] },
    });

    let remindersEnabled = true;
    const makeFd = () =>
      new FeedDeliverer({
        db,
        requestWait: waitStore,
        hasReminders: () => remindersEnabled,
        rules: [
          {
            id: 'r-imm',
            enabled: true,
            push: 'immediate',
            when: ['request'],
            to: { channel: 'imm-bot', account: 'default', conversationId: 'chat-imm' },
          },
          {
            id: 'r-quiet',
            enabled: true,
            push: 'on_reminder',
            when: ['request'],
            to: quietRoute,
          },
        ],
        owners: () => ['quiet-dm:alice'],
        ownerRoute: () => quietRoute,
        hub,
        hasPendingRequest: (sk, rid) => pending.has(`${sk}/${rid}`),
        resolveRequest: async (sk, rid, decision) => {
          resolvedCalls.push({ sk, rid, decision });
          pending.delete(`${sk}/${rid}`);
          return { ok: true };
        },
        isOwnerObservedSession: () => false,
        agentOf: () => 'main',
        channelFor: (r) => {
          if (r.channel === 'imm-bot') return { adapter: immCh, account: 'default' };
          if (r.channel === 'quiet-dm') return { adapter: quietDmCh, account: 'default' };
          return undefined;
        },
        configuredAccounts: () => ['default'],
        outbox,
        waits: { dispatcher, routeOf: () => undefined } as never,
        turnNoticeAfterMs: () => 0,
        log: (level, msg) => void logs.push({ level, msg }),
      });

    // 1. Headless guard when remindAfterMs is empty (`hasReminders() === false`):
    //    `push: 'on_reminder'` alone must NOT upgrade headless restricted owner approval and logs startup warning.
    {
      const dbGuard = new DatabaseSync(':memory:');
      const warnLogs: string[] = [];
      const guardFd = new FeedDeliverer({
        db: dbGuard,
        hasReminders: () => false,
        rules: [{ id: 'only-quiet', enabled: true, push: 'on_reminder', when: ['request'], to: quietRoute }],
        owners: () => ['quiet-dm:alice'],
        ownerRoute: () => null,
        hub,
        hasPendingRequest: () => false,
        resolveRequest: async () => ({ ok: true }),
        isOwnerObservedSession: () => false,
        agentOf: () => 'main',
        channelFor: (r) => (r.channel === 'quiet-dm' ? { adapter: quietDmCh, account: 'default' } : undefined),
        configuredAccounts: () => ['default'],
        outbox,
        waits: { dispatcher, routeOf: () => undefined } as never,
        turnNoticeAfterMs: () => 0,
        log: (lvl, msg) => {
          if (lvl === 'warn') warnLogs.push(msg);
        },
      });
      guardFd.start();
      expect(warnLogs.some((m) => m.includes('only-quiet') && m.includes('remindAfterMs is empty'))).toBe(true);
      const localDeny = { kind: 'auto' as const, decision: { kind: 'deny' as const, message: 'restricted' } };
      const ownerCtx = {
        sessionKey: 's:h',
        turnId: 't1',
        run: { harness: 'h', model: 'm', profile: 'restricted' as const },
        inputs: [{ inputId: 'i1', origin: { kind: 'human' as const, principal: { id: 'quiet-dm:alice', labels: ['owner'] }, evidence: 'local' as const }, content: [{ type: 'text' as const, text: 'hi' }], replyRoute: null }],
        replyRoute: null,
        deliveries: [],
      };
      expect(guardFd.resolveStep(mkReq('r_headless', 'Run cmd') as any, ownerCtx as any, localDeny)).toEqual(localDeny);
      await guardFd.stop();
    }

    // 2. Default `push: 'immediate'` vs quiet `push: 'on_reminder'`:
    //    at t=0: immCh receives 1 (initial), quietDmCh receives 0.
    //    at Rem 1: both receive 1 (:rem:1); at Rem 2: both receive 1 (:rem:2).
    const fd = makeFd();
    fd.start();
    const r1 = mkReq('r1', 'Deploy prod');
    waitStore.upsertOpen({
      sessionKey: 's:w',
      turnKey: 't1',
      requestId: 'r1',
      state: 'open',
      openedAt: 1000,
      waitingSince: 1000,
      riskLevel: 'high',
      nextAction: 'remind',
      nextActionAt: 601_000,
      expiresAt: 86_401_000,
      kind: 'tool_approval',
      title: 'Deploy prod',
    });
    fd.onRequestOpened('s:w', r1, { openedAt: 1000, turnId: 't1' });
    await until(() => immCh.sent.length === 1);
    await new Promise((r) => setTimeout(r, 30));
    expect(quietDmCh.sent).toHaveLength(0);

    // Fire Rem 1 and Rem 2 via deliverReminder.
    fd.deliverReminder({
      type: 'remind',
      sessionKey: 's:w',
      turnId: 't1',
      turnKey: 't1',
      requestId: 'r1',
      request: r1,
      stage: 1,
      totalStages: 2,
      openedAt: 1000,
      waitingSince: 1000,
      remindedAt: 601_000,
      riskLevel: 'high',
      nextAction: 'remind',
      nextActionAt: 7_201_000,
      nextReminderIndex: 2,
      expiresAt: 86_401_000,
    });
    await until(() => immCh.sent.length === 2 && quietDmCh.sent.length === 1);
    expect(waitStore.get('s:w', 't1', 'r1')?.reminderStage).toBe(1);

    fd.deliverReminder({
      type: 'remind',
      sessionKey: 's:w',
      turnId: 't1',
      turnKey: 't1',
      requestId: 'r1',
      request: r1,
      stage: 2,
      totalStages: 2,
      openedAt: 1000,
      waitingSince: 1000,
      remindedAt: 7_201_000,
      riskLevel: 'high',
      nextAction: 'expire_park',
      nextActionAt: 86_401_000,
      expiresAt: 86_401_000,
    });
    await until(() => immCh.sent.length === 3 && quietDmCh.sent.length === 2);
    expect(waitStore.get('s:w', 't1', 'r1')?.reminderStage).toBe(2);

    // FeedDelivery list carries additive stage / reminderIndex / waitState / nextAction / nextActionAt fields.
    const ownerOrigin: Origin = {
      kind: 'human',
      principal: { id: 'quiet-dm:alice', labels: ['owner'] },
      evidence: 'platform_signed',
      via: 'quiet-dm',
      adapter: 'quiet-dm',
    };
    const listOutcome = fd.list(ownerOrigin, { sessionKey: 's:w', requestId: 'r1' });
    expect(listOutcome.ok).toBe(true);
    const listed = (listOutcome.ok ? (listOutcome.value as { deliveries: FeedDelivery[] }).deliveries : []);
    expect(listed.some((d) => d.stage === 'initial' && d.reminderIndex === undefined)).toBe(true);
    const rem1 = listed.find((d) => d.channel === 'quiet-dm' && d.reminderIndex === 1);
    const rem2 = listed.find((d) => d.channel === 'quiet-dm' && d.reminderIndex === 2);
    expect(rem1).toMatchObject({ stage: 'reminder', reminderIndex: 1, waitState: 'reminded', nextAction: 'expire_park' });
    expect(rem2).toMatchObject({ stage: 'reminder', reminderIndex: 2, waitState: 'reminded', nextAction: 'expire_park', nextActionAt: 86_401_000 });

    // 3. Buttonless DM bare "1" reply after 2 reminders: shortNum reused & logical-request dedup resolves cleanly (never "Multiple open requests").
    const dm1Meta = JSON.parse(
      (db.prepare("SELECT meta_json FROM feed_deliveries WHERE id = ?").get(rem1!.id) as { meta_json: string }).meta_json,
    ) as { shortNum?: number };
    const dm2Meta = JSON.parse(
      (db.prepare("SELECT meta_json FROM feed_deliveries WHERE id = ?").get(rem2!.id) as { meta_json: string }).meta_json,
    ) as { shortNum?: number };
    expect(dm1Meta.shortNum).toBe(1);
    expect(dm2Meta.shortNum).toBe(1);

    const bareReply = await fd.matchTextReply({
      env: fakeEnvelope({
        id: 'm-bare-1',
        channel: 'quiet-dm',
        account: 'default',
        conversation: { id: 'dm-owner', kind: 'dm' },
        sender: { channelUserId: 'alice', evidence: 'platform_signed' },
        text: '1',
      }),
      origin: { kind: 'human', principal: { id: 'quiet-dm:alice', labels: ['owner'] }, evidence: 'platform_signed', via: 'quiet-dm', adapter: 'quiet-dm' },
    });
    expect(bareReply?.result).toEqual({ ok: true });
    expect(resolvedCalls).toEqual([{ sk: 's:w', rid: 'r1', decision: { kind: 'allow_once' } }]);

    // 4. Destination-grouped `!caps.edit` close dedup in onRequestResolved:
    //    quietDmCh had 2 open reminder messages (rem1 & rem2), so closing sends ONLY ONE settlement follow-up line.
    const quietSentBeforeClose = quietDmCh.sent.length;
    fd.onRequestResolved('s:w', 'r1', { kind: 'allow_once' }, { kind: 'human', id: 'quiet-dm:alice', where: 'quiet-dm' }, undefined, 't1');
    await until(() => immCh.sent.every((m) => m.edits.length === 1) && quietDmCh.sent.length === quietSentBeforeClose + 1);
    await new Promise((r) => setTimeout(r, 40));
    expect(quietDmCh.sent.length).toBe(quietSentBeforeClose + 1);

    // 5. Destination-grouped `!caps.edit` close dedup in reconcileOpenRequests AND quoted reply to expired receipt (Gate 5):
    pending.add('s:w/r2');
    const r2 = mkReq('r2', 'Run migration');
    waitStore.upsertOpen({
      sessionKey: 's:w',
      turnKey: 't2',
      requestId: 'r2',
      state: 'open',
      openedAt: 2000,
      waitingSince: 2000,
      riskLevel: 'high',
      expiresAt: 86_402_000,
      kind: 'tool_approval',
      title: 'Run migration',
    });
    fd.deliverReminder({
      type: 'remind',
      sessionKey: 's:w',
      turnId: 't2',
      turnKey: 't2',
      requestId: 'r2',
      request: r2,
      stage: 1,
      totalStages: 2,
      openedAt: 2000,
      waitingSince: 2000,
      remindedAt: 602_000,
      riskLevel: 'high',
      nextAction: 'remind',
      nextActionAt: 7_202_000,
      nextReminderIndex: 2,
      expiresAt: 86_402_000,
    });
    fd.deliverReminder({
      type: 'remind',
      sessionKey: 's:w',
      turnId: 't2',
      turnKey: 't2',
      requestId: 'r2',
      request: r2,
      stage: 2,
      totalStages: 2,
      openedAt: 2000,
      waitingSince: 2000,
      remindedAt: 7_202_000,
      riskLevel: 'high',
      nextAction: 'expire_park',
      nextActionAt: 86_402_000,
      expiresAt: 86_402_000,
    });
    await until(() => quietDmCh.sent.length === quietSentBeforeClose + 3);
    const r2MsgId = quietDmCh.sent.at(-1)!.providerMessageId;
    await fd.stop();

    // Simulate expiry across restart: r2 is no longer pending, marked expired_parked in waitStore + log.
    pending.delete('s:w/r2');
    const hint = 'Request "Run migration" expired unanswered; send a message in s:w to resume.';
    waitStore.markExpiredParked({
      sessionKey: 's:w',
      turnKey: 't2',
      requestId: 'r2',
      resumeHint: hint,
      settledAt: 86_402_000,
      settledReason: 'expired_parked',
      kind: 'tool_approval',
      title: 'Run migration',
    });
    hub.append('s:w', {
      ts: 86_402_000,
      turnId: 't2',
      level: 'primary',
      audience: 'approval',
      durability: 'durable',
      body: { t: 'request.resolved', requestId: 'r2', decision: null, by: 'timeout', reason: 'expired_parked' },
    });

    // Seed wait_notices with request.expired_parked and request.default_assumed to verify delivery under `when: ['request']` & anti-mirror backfill.
    waitReg.putNotice(
      'quiet-dm:alice',
      'request_parked:s:w:t2:r2',
      { code: 'request.expired_parked', text: hint, target: 's:w', requestKind: 'tool_approval' },
      's:w',
    );
    waitReg.putNotice(
      'quiet-dm:alice',
      'default_assumed:s:w:t3:q1',
      { code: 'request.default_assumed', text: 'Assumed default "staging" for Env?', target: 's:w', requestKind: 'question' },
      's:w',
    );

    const quietCountBeforeRestart = quietDmCh.sent.length;
    const fd2 = makeFd();
    fd2.start();
    // Expect: 1 deduplicated close line for r2 (not 2!) + 2 backfilled owner notices (expired_parked + default_assumed) = +3 messages.
    await until(() => quietDmCh.sent.length === quietCountBeforeRestart + 3, 3000);
    await new Promise((r) => setTimeout(r, 50));
    expect(quietDmCh.sent.length).toBe(quietCountBeforeRestart + 3);
    const afterRestartTexts = quietDmCh.sent.slice(quietCountBeforeRestart).map((m) => m.msg.text);
    expect(afterRestartTexts.filter((t) => t.includes('Expired — turn parked'))).toHaveLength(1);
    expect(afterRestartTexts.some((t) => t.includes('send a message in s:w to resume'))).toBe(true);
    expect(afterRestartTexts.some((t) => t.includes('Assumed default "staging"'))).toBe(true);

    // Gate 5: Quoted DM reply to expired r2 receipt returns request_expired + resumeHint (never "Already resolved (via timeout).").
    const quotedRes = await fd2.matchTextReply({
      env: {
        ...fakeEnvelope({
          id: 'm-quote-exp',
          channel: 'quiet-dm',
          account: 'default',
          conversation: { id: 'dm-owner', kind: 'dm' },
          sender: { channelUserId: 'alice', evidence: 'platform_signed' },
          text: '1',
        }),
        parentMessageId: r2MsgId,
      },
      origin: { kind: 'human', principal: { id: 'quiet-dm:alice', labels: ['owner'] }, evidence: 'platform_signed', via: 'quiet-dm', adapter: 'quiet-dm' },
    });
    expect(quotedRes?.result).toEqual({ ok: false, reason: 'request_expired', message: hint });
    await until(() => quietDmCh.sent.length === quietCountBeforeRestart + 4);
    expect(quietDmCh.sent.at(-1)!.msg.text).toContain(hint);
    expect(quietDmCh.sent.at(-1)!.msg.text).not.toContain('Already resolved (via timeout)');

    await fd2.stop();
  });

  it('crash-atomic reminder persistence (startupBuffer deferral, v1->v2 missing row upsert, rollback atomicity) and sequential idle requestId follow-ups #FD-5 #RQ-7 #RS-7', async () => {
    const db = new DatabaseSync(':memory:');
    const log = new MemorySessionLog();
    const hub = new Hub(log);
    const outbox = new Outbox(new MemoryOutboxStore());
    const waitReg = new WaitRegistry({ db });
    const dispatcher = new WaitDispatcher(waitReg);
    const waitStore = new RequestWaitStore({ db });
    const textCh = new FakeChannel('text-dm', {
      ...defaultChannelCaps,
      buttons: false,
      edit: false,
      approvals: 'none',
      defaultTier: 'final',
    });
    const textRoute: ReplyRoute = { channel: 'text-dm', account: 'default', conversationId: 'dm-owner' };
    const pending = new Set<string>();
    const committedEvents: Array<{ requestId: string; stage: number }> = [];

    const makeFd = () =>
      new FeedDeliverer({
        db,
        requestWait: waitStore,
        hasReminders: () => true,
        onReminderCommitted: (ev) => committedEvents.push({ requestId: ev.requestId, stage: ev.stage }),
        rules: [{ id: 'r-text', enabled: true, push: 'immediate', when: ['request'], to: textRoute }],
        owners: () => ['text-dm:alice'],
        ownerRoute: () => null,
        hub,
        hasPendingRequest: (sk, rid) => pending.has(`${sk}/${rid}`),
        resolveRequest: async () => ({ ok: true }),
        isOwnerObservedSession: () => false,
        agentOf: () => 'main',
        channelFor: (r) => (r.channel === 'text-dm' ? { adapter: textCh, account: 'default' } : undefined),
        configuredAccounts: () => ['default'],
        outbox,
        waits: { dispatcher, routeOf: () => undefined } as never,
        turnNoticeAfterMs: () => 0,
        log: () => {},
      });

    const mkReq = (requestId: string, title: string) => ({
      t: 'request.opened' as const,
      requestId,
      kind: 'tool_approval' as const,
      title,
      risk: { writes: true, elevated: true },
      allowedDecisions: ['allow_once', 'deny'] as ('allow_once' | 'deny')[],
      allowAlways: false,
      defaultDeny: true,
      resolver: { kind: 'human' as const, principals: ['text-dm:alice'], routes: [] },
    });

    // 1. Pre-start deliverReminder buffers and returns false without mutating feed_deliveries or request_wait_state.
    //    Also tests v1->v2 upgrade (NO pre-existing row in request_wait_state): start() drains buffer and inserts both atomically.
    const fd = makeFd();
    pending.add('s:boot/r_v1');
    const rV1 = mkReq('r_v1', 'Upgrade approval');
    const bufferedResult = fd.deliverReminder({
      type: 'remind',
      sessionKey: 's:boot',
      turnId: 't1',
      turnKey: 't1',
      requestId: 'r_v1',
      request: rV1,
      stage: 1,
      totalStages: 2,
      openedAt: 1000,
      waitingSince: 1000,
      remindedAt: 601_000,
      riskLevel: 'high',
      nextAction: 'remind',
      nextActionAt: 7_201_000,
      nextReminderIndex: 2,
      expiresAt: 86_401_000,
    });
    const ownerOrigin: Origin = {
      kind: 'human',
      principal: { id: 'text-dm:alice', labels: ['owner'] },
      evidence: 'platform_signed',
      via: 'text-dm',
      adapter: 'text-dm',
    };
    const listDeliveries = (sessionKey: string, requestId: string) => {
      const r = fd.list(ownerOrigin, { sessionKey, requestId });
      expect(r.ok).toBe(true);
      return r.ok ? r.value.deliveries : [];
    };

    expect(bufferedResult).toBe(false);
    expect(waitStore.get('s:boot', 't1', 'r_v1')).toBeUndefined();
    expect(listDeliveries('s:boot', 'r_v1')).toEqual([]);
    expect(committedEvents).toEqual([]);

    // Now start() runs: drains buffer, inserts feed_deliveries + upserts request_wait_state in ONE tx.
    fd.start();
    await until(() => textCh.sent.length === 1);
    const v1Wait = waitStore.get('s:boot', 't1', 'r_v1');
    expect(v1Wait).toMatchObject({ state: 'reminded', reminderStage: 1, nextAction: 'remind', nextActionAt: 7_201_000 });
    expect(listDeliveries('s:boot', 'r_v1')).toHaveLength(1);
    expect(committedEvents).toEqual([{ requestId: 'r_v1', stage: 1 }]);

    // 2. Rollback atomicity: if markReminderSent throws inside runInTx, feed_deliveries insert is rolled back too.
    pending.add('s:boot/r_rb');
    const origMark = waitStore.markReminderSent.bind(waitStore);
    waitStore.markReminderSent = () => {
      throw new Error('forced rollback');
    };
    expect(() =>
      fd.deliverReminder({
        type: 'remind',
        sessionKey: 's:boot',
        turnId: 't_rb',
        turnKey: 't_rb',
        requestId: 'r_rb',
        request: mkReq('r_rb', 'Rollback test'),
        stage: 1,
        totalStages: 1,
        openedAt: 2000,
        waitingSince: 2000,
        remindedAt: 602_000,
        riskLevel: 'high',
        nextAction: 'expire_park',
        nextActionAt: 86_402_000,
        expiresAt: 86_402_000,
      }),
    ).toThrow('forced rollback');
    waitStore.markReminderSent = origMark;
    expect(listDeliveries('s:boot', 'r_rb')).toEqual([]);
    expect(waitStore.get('s:boot', 't_rb', 'r_rb')).toBeUndefined();

    // 3. Sequential idle requests (turnId === undefined, distinct openedAt/turnKey) reusing the same requestId
    //    on a `!caps.edit` channel must BOTH get their settlement follow-up line.
    const sentBeforeIdle = textCh.sent.length;
    pending.add('s:idle/same-id');
    fd.onRequestOpened('s:idle', mkReq('same-id', 'First idle'), { openedAt: 10_000 });
    await until(() => textCh.sent.length === sentBeforeIdle + 1);
    pending.delete('s:idle/same-id');
    fd.onRequestResolved('s:idle', 'same-id', { kind: 'allow_once' }, { kind: 'human', id: 'text-dm:alice', where: 'text-dm' });
    await until(() => textCh.sent.length === sentBeforeIdle + 2);
    expect(textCh.sent.at(-1)!.msg.text).toContain('Resolved: First idle');

    // Second idle request reusing 'same-id' with a later openedAt (different idle:<openedAt> turnKey).
    pending.add('s:idle/same-id');
    fd.onRequestOpened('s:idle', mkReq('same-id', 'Second idle'), { openedAt: 20_000 });
    await until(() => textCh.sent.length === sentBeforeIdle + 3);
    pending.delete('s:idle/same-id');
    fd.onRequestResolved('s:idle', 'same-id', { kind: 'allow_once' }, { kind: 'human', id: 'text-dm:alice', where: 'text-dm' });
    await until(() => textCh.sent.length === sentBeforeIdle + 4);
    expect(textCh.sent.at(-1)!.msg.text).toContain('Resolved: Second idle');

    await fd.stop();
  });
});
