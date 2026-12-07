import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Decision, KernelContext, ModuleManifest, Origin } from '@agents-io/protocol';
import { MemorySessionLog, Router, ownerIdentities, ownerPrincipalsOf, questionActionId } from '@agents-io/session';
import { FakeChannel, FakeHarness, defaultChannelCaps, type FakeTurnScript } from '@agents-io/testkit';
import { ChannelRegistry, HarnessRegistry, ModuleRegistry } from '@agents-io/kernel';
import { Gateway, resolveConfig } from '../src/defaults.js';
import { resolveExternalMcp } from '../src/external-mcp.js';
import { resolvePeerClients } from '../src/peers.js';
import { cleanups, daemon as startDaemon, tmp, until } from './helpers.js';

const CARD_CAPS = {
  ...defaultChannelCaps,
  buttons: true,
  edit: true,
  approvals: 'buttons' as const,
  defaultTier: 'card' as const,
};

describe('owner principals named through identities and host tables', () => {
  it('resolves headless approval and headless question via channel callback when owner is mapped through identities with owner label #FD-4 #RQ-1', async () => {
    const cardBot = new FakeChannel('card-bot', CARD_CAPS);
    const seen: Decision[] = [];
    let reqSeq = 0;

    const script: FakeTurnScript = async (t) => {
      const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
      if (text.includes('ask-approval')) {
        const id = `req-ap-${++reqSeq}`;
        t.emit({
          t: 'request.opened',
          requestId: id,
          kind: 'tool_approval',
          title: 'Run shell command',
          risk: { writes: true },
          allowedDecisions: ['allow_once', 'allow_session', 'deny'],
          allowAlways: true,
          defaultDeny: true,
        });
        const d = await t.waitDecision(id);
        seen.push(d);
        t.emit({ t: 'text.snapshot', text: `approved:${d.kind}`, final: true }, { audience: 'answer' });
        return;
      }
      if (text.includes('ask-question')) {
        const id = `req-q-${++reqSeq}`;
        t.emit({
          t: 'request.opened',
          requestId: id,
          kind: 'question',
          title: 'Pick target',
          questions: [
            {
              id: 'env',
              text: 'Pick target',
              options: [
                { label: 'staging' },
                { label: 'prod' },
              ],
            },
          ],
          allowedDecisions: ['answer'],
          allowAlways: false,
          defaultDeny: false,
        });
        const d = await t.waitDecision(id);
        seen.push(d);
        t.emit({ t: 'text.snapshot', text: `answered:${JSON.stringify(d)}`, final: true }, { audience: 'answer' });
        return;
      }
      t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
    };

    const w = await startDaemon({
      script,
      moreChannels: [cardBot],
      raw: {
        harnesses: { default: { use: 'claude-code' } },
        defaultHarness: 'default',
        // Real restricted profile so headless approvals are not auto-approved and go through FeedDeliverer.resolveStep.
        agents: { default: { harness: 'default', profile: 'restricted' } },
        defaultAgent: 'default',
        policy: { owners: ['card-bot:u_owner_1'] },
        identities: [
          { channel: 'card-bot', channelUserId: 'u_owner_1', principal: 'owner-person', labels: ['family', 'owner'] },
          { channel: 'card-bot', channelUserId: 'u_member_1', principal: 'family-member', labels: ['family'] },
        ],
        feed: {
          routes: [
            { id: 'r-card', when: ['request'], to: { channel: 'card-bot', account: 'default', conversationId: 'dm-owner' } },
          ],
        },
      },
    });

    // 1. Headless approval (replyRoute: null, restricted profile) answered via channel button callback.
    await cardBot.inject({
      id: 'in-headless-ap',
      sender: { channelUserId: 'u_owner_1', evidence: 'platform_signed' },
      conversation: { id: 'c-headless-ap', kind: 'dm' },
      replyRoute: null,
      text: 'ask-approval',
    });
    const apSession = 'card-bot:default:c-headless-ap';
    await until(() => w.gw.hub.snapshot(apSession).pendingRequests.length === 1 && cardBot.sent.length >= 1);
    const apReqId = w.gw.hub.snapshot(apSession).pendingRequests[0]!.requestId;

    // Non-owner mapped in identities (without owner label) must be refused with not_eligible.
    const nonOwnerAp = await cardBot.inject({
      id: 'cb-non-owner-ap',
      sender: { channelUserId: 'u_member_1', evidence: 'platform_signed' },
      conversation: { id: 'dm-owner', kind: 'dm' },
      content: [{ type: 'event', name: 'action', data: { actionId: `req:${apReqId}:allow_once` } }],
    });
    expect(nonOwnerAp).toMatchObject({ accepted: true, actionResult: { ok: false, reason: 'not_eligible' } });
    expect(w.gw.hub.snapshot(apSession).pendingRequests).toHaveLength(1);

    // Unmapped stranger must also be refused with not_eligible.
    const strangerAp = await cardBot.inject({
      id: 'cb-stranger-ap',
      sender: { channelUserId: 'u_stranger', evidence: 'platform_signed' },
      conversation: { id: 'dm-owner', kind: 'dm' },
      content: [{ type: 'event', name: 'action', data: { actionId: `req:${apReqId}:allow_once` } }],
    });
    expect(strangerAp).toMatchObject({ accepted: true, actionResult: { ok: false, reason: 'not_eligible' } });
    expect(w.gw.hub.snapshot(apSession).pendingRequests).toHaveLength(1);

    // Identities-mapped owner clicks the approval button -> resolved once, by owner-person, where card-bot.
    const ownerAp = await cardBot.inject({
      id: 'cb-owner-ap',
      sender: { channelUserId: 'u_owner_1', evidence: 'platform_signed' },
      conversation: { id: 'dm-owner', kind: 'dm' },
      content: [{ type: 'event', name: 'action', data: { actionId: `req:${apReqId}:allow_once` } }],
    });
    expect(ownerAp).toMatchObject({ accepted: true, actionResult: { ok: true } });
    await until(() => w.gw.hub.snapshot(apSession).pendingRequests.length === 0 && seen.length === 1);
    expect(seen[0]).toEqual({ kind: 'allow_once' });

    const apResolved = w.gw.hub.log.read(apSession, 0).filter((e) => e.body.t === 'request.resolved');
    expect(apResolved).toHaveLength(1);
    expect(apResolved[0]!.body.t === 'request.resolved' && apResolved[0]!.body.by).toEqual({
      kind: 'human',
      id: 'owner-person',
      where: 'card-bot',
    });

    // Second click must not double-settle.
    const dupAp = await cardBot.inject({
      id: 'cb-owner-ap-dup',
      sender: { channelUserId: 'u_owner_1', evidence: 'platform_signed' },
      conversation: { id: 'dm-owner', kind: 'dm' },
      content: [{ type: 'event', name: 'action', data: { actionId: `req:${apReqId}:deny` } }],
    });
    expect(dupAp).toMatchObject({ accepted: true, actionResult: { ok: false, reason: 'already_resolved' } });
    expect(seen).toHaveLength(1);

    // 2. Headless question (replyRoute: null) answered via channel form callback.
    await cardBot.inject({
      id: 'in-headless-q',
      sender: { channelUserId: 'u_owner_1', evidence: 'platform_signed' },
      conversation: { id: 'c-headless-q', kind: 'dm' },
      replyRoute: null,
      text: 'ask-question',
    });
    const qSession = 'card-bot:default:c-headless-q';
    await until(() => w.gw.hub.snapshot(qSession).pendingRequests.length === 1 && cardBot.sent.length >= 2);
    const qReqId = w.gw.hub.snapshot(qSession).pendingRequests[0]!.requestId;
    const askId = questionActionId(qSession, qReqId);

    // Non-owner mapped in identities (without owner label) must be refused.
    const nonOwnerQ = await cardBot.inject({
      id: 'cb-non-owner-q',
      sender: { channelUserId: 'u_member_1', evidence: 'platform_signed' },
      conversation: { id: 'dm-owner', kind: 'dm' },
      content: [{ type: 'event', name: 'action', data: { actionId: askId, formValue: { q0_choice: '0' } } }],
    });
    expect(nonOwnerQ).toMatchObject({ accepted: true, actionResult: { ok: false, reason: 'not_eligible' } });
    expect(w.gw.hub.snapshot(qSession).pendingRequests).toHaveLength(1);

    // Identities-mapped owner answers the question -> resolved once, by owner-person, where card-bot.
    const ownerQ = await cardBot.inject({
      id: 'cb-owner-q',
      sender: { channelUserId: 'u_owner_1', evidence: 'platform_signed' },
      conversation: { id: 'dm-owner', kind: 'dm' },
      content: [{ type: 'event', name: 'action', data: { actionId: askId, formValue: { q0_choice: '0' } } }],
    });
    expect(ownerQ).toMatchObject({ accepted: true, actionResult: { ok: true } });
    await until(() => w.gw.hub.snapshot(qSession).pendingRequests.length === 0 && seen.length === 2);
    expect(seen[1]).toEqual({ kind: 'answer', answers: { env: 'staging' } });

    const qResolved = w.gw.hub.log.read(qSession, 0).filter((e) => e.body.t === 'request.resolved');
    expect(qResolved).toHaveLength(1);
    expect(qResolved[0]!.body.t === 'request.resolved' && qResolved[0]!.body.by).toEqual({
      kind: 'human',
      id: 'owner-person',
      where: 'card-bot',
    });

    // Second callback must not double-settle.
    const dupQ = await cardBot.inject({
      id: 'cb-owner-q-dup',
      sender: { channelUserId: 'u_owner_1', evidence: 'platform_signed' },
      conversation: { id: 'dm-owner', kind: 'dm' },
      content: [{ type: 'event', name: 'action', data: { actionId: askId, formValue: { q0_choice: '1' } } }],
    });
    expect(dupQ).toMatchObject({ accepted: true, actionResult: { ok: false, reason: 'already_resolved_or_unknown_request' } });
    expect(seen).toHaveLength(2);
  });

  it('supports owner named solely in identities, denies identities-demoted policy.owners entries, and expands feed/wait/host owner principals #FD-4 #WN-6', async () => {
    const cardBot = new FakeChannel('card-bot', CARD_CAPS);
    const seen: Decision[] = [];
    let reqSeq = 0;

    const script: FakeTurnScript = async (t) => {
      const id = `req-idonly-${++reqSeq}`;
      t.emit({
        t: 'request.opened',
        requestId: id,
        kind: 'question',
        title: 'Proceed?',
        questions: [{ id: 'ok', text: 'Proceed?', options: [{ label: 'yes' }, { label: 'no' }] }],
        allowedDecisions: ['answer'],
        allowAlways: false,
        defaultDeny: false,
      });
      const d = await t.waitDecision(id);
      seen.push(d);
      t.emit({ t: 'text.snapshot', text: 'done', final: true }, { audience: 'answer' });
    };

    const w = await startDaemon({
      script,
      moreChannels: [cardBot],
      raw: {
        // u_demoted is in policy.owners, but overridden in identities WITHOUT the owner label: must gain nothing.
        policy: { owners: ['card-bot:u_demoted'] },
        identities: [
          { channel: 'card-bot', channelUserId: 'u_demoted', principal: 'card-bot:u_demoted', labels: ['family'] },
          { channel: 'card-bot', channelUserId: 'u_named_owner', principal: 'named-owner', labels: ['owner'] },
        ],
        feed: {
          routes: [
            { id: 'r-card', when: ['request'], to: { channel: 'card-bot', account: 'default', conversationId: 'dm-owner' } },
          ],
        },
      },
    });

    const client = await w.client();

    // 1. Headless question: demoted identity is refused, identities-only owner succeeds.
    await client.command({ type: 'input', sessionKey: 's:idonly-1', input: { content: [{ type: 'text', text: 'go' }] }, mode: 'queue' });
    await until(() => w.gw.hub.snapshot('s:idonly-1').pendingRequests.length === 1 && cardBot.sent.length >= 1);
    const req1 = w.gw.hub.snapshot('s:idonly-1').pendingRequests[0]!;
    expect(req1.resolver?.kind === 'human' && req1.resolver.principals).toContain('named-owner');
    expect(req1.resolver?.kind === 'human' && req1.resolver.principals).not.toContain('card-bot:u_demoted');

    const ask1 = questionActionId('s:idonly-1', req1.requestId);
    const demotedRes = await cardBot.inject({
      id: 'cb-demoted',
      sender: { channelUserId: 'u_demoted', evidence: 'platform_signed' },
      conversation: { id: 'dm-owner', kind: 'dm' },
      content: [{ type: 'event', name: 'action', data: { actionId: ask1, formValue: { q0_choice: '0' } } }],
    });
    expect(demotedRes).toMatchObject({ accepted: true, actionResult: { ok: false, reason: 'not_eligible' } });

    const ownerRes = await cardBot.inject({
      id: 'cb-named-owner',
      sender: { channelUserId: 'u_named_owner', evidence: 'platform_signed' },
      conversation: { id: 'dm-owner', kind: 'dm' },
      content: [{ type: 'event', name: 'action', data: { actionId: ask1, formValue: { q0_choice: '0' } } }],
    });
    expect(ownerRes).toMatchObject({ accepted: true, actionResult: { ok: true } });
    await until(() => w.gw.hub.snapshot('s:idonly-1').pendingRequests.length === 0 && seen.length === 1);

    // 2. Host-pushed identity with owner label is eligible while active, and revoked when host disconnects (onHostDown: suspend).
    const host = await w.host({ name: 'test-host', consumer: 'test-host' });
    const put = await host.bindingsPut({
      version: 'h1',
      bindings: [],
      identities: [{ channel: 'card-bot', channelUserId: 'u_host_owner', principal: 'host-owner', labels: ['owner'] }],
      onHostDown: 'suspend',
    });
    expect(put).toMatchObject({ active: true });

    await client.command({ type: 'input', sessionKey: 's:host-1', input: { content: [{ type: 'text', text: 'go' }] }, mode: 'queue' });
    await until(() => w.gw.hub.snapshot('s:host-1').pendingRequests.length === 1);
    const req2 = w.gw.hub.snapshot('s:host-1').pendingRequests[0]!;
    expect(req2.resolver?.kind === 'human' && req2.resolver.principals).toContain('host-owner');

    const hostOwnerRes = await cardBot.inject({
      id: 'cb-host-owner',
      sender: { channelUserId: 'u_host_owner', evidence: 'platform_signed' },
      conversation: { id: 'dm-owner', kind: 'dm' },
      content: [{ type: 'event', name: 'action', data: { actionId: questionActionId('s:host-1', req2.requestId), formValue: { q0_choice: '0' } } }],
    });
    expect(hostOwnerRes).toMatchObject({ accepted: true, actionResult: { ok: true } });
    await until(() => w.gw.hub.snapshot('s:host-1').pendingRequests.length === 0 && seen.length === 2);

    // Disconnect host -> host table suspends -> host-owner is no longer in resolver.principals.
    await host.close();
    await until(() => !w.gw.router.hostConnected);

    await client.command({ type: 'input', sessionKey: 's:host-2', input: { content: [{ type: 'text', text: 'go' }] }, mode: 'queue' });
    await until(() => w.gw.hub.snapshot('s:host-2').pendingRequests.length === 1);
    const req3 = w.gw.hub.snapshot('s:host-2').pendingRequests[0]!;
    expect(req3.resolver?.kind === 'human' && req3.resolver.principals).not.toContain('host-owner');
    await client.command({ type: 'resolve', sessionKey: 's:host-2', requestId: req3.requestId, decision: { kind: 'answer', answers: { ok: 'yes' } } });
    await until(() => w.gw.hub.snapshot('s:host-2').pendingRequests.length === 0);

    // Also verify a request opened on a turn started by named-owner expands to local owner ('me') too.
    await cardBot.inject({
      id: 'in-named-owner-routed',
      sender: { channelUserId: 'u_named_owner', evidence: 'platform_signed' },
      conversation: { id: 'c-named-owner', kind: 'dm' },
      text: 'ask-from-named-owner',
    });
    const namedSession = 'card-bot:default:c-named-owner';
    await until(() => w.gw.hub.snapshot(namedSession).pendingRequests.length === 1);
    const req4 = w.gw.hub.snapshot(namedSession).pendingRequests[0]!;
    expect(req4.resolver?.kind === 'human' && req4.resolver.principals).toEqual(expect.arrayContaining(['named-owner', 'me']));
    await client.command({ type: 'resolve', sessionKey: namedSession, requestId: req4.requestId, decision: { kind: 'answer', answers: { ok: 'yes' } } });
    await until(() => w.gw.hub.snapshot(namedSession).pendingRequests.length === 0);
  });

  it('refuses peers claiming an identities-mapped owner principal and exposes it through KernelContext.owner() #ID-10', async () => {
    const dir = tmp('aio-owner-id10-');
    let k!: KernelContext;
    const probe: ModuleManifest<undefined> = { id: 'probe', kind: 'feature', setup: (ctx) => ((k = ctx), {}) };
    const registries = { harnessRegistry: new HarnessRegistry([]), channelRegistry: new ChannelRegistry([]), moduleRegistry: new ModuleRegistry([probe]) };
    const raw = {
      policy: { owners: ['fake:u_owner'] },
      identities: [{ channel: 'fake', channelUserId: 'u_owner', principal: 'owner-person', labels: ['family', 'owner'] }],
      local: { principal: 'me' },
      cwd: dir,
    };
    const config = { ...resolveConfig(raw, { env: {}, baseDir: dir, cwd: dir, ...registries }), socketPath: join(dir, 'run', 'aio.sock') };
    const harness = new FakeHarness(async (t) => {
      t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
    });
    const gw = await Gateway.start({ config, ...registries, harness, log: new MemorySessionLog(), channels: [{ adapter: new FakeChannel('fake') }], logger: () => {} });
    cleanups.push(() => gw.stop());

    expect(k.owner()).toEqual({ principals: ['owner-person'] });

    const spoofPeer: Origin = { kind: 'peer', principal: { id: 'owner-person', labels: [] }, evidence: 'device_only', via: 'module:probe', adapter: 'probe' };
    await expect(
      k.lanes.input('s1', { inputId: 'i1', origin: spoofPeer, content: [{ type: 'text', text: 'hi' }], replyRoute: null, channelContext: {} }),
    ).rejects.toThrow('owner-person is an owner, never a peer');
    await expect(
      k.lanes.command({ type: 'input', sessionKey: 's1', mode: 'queue', input: { content: [{ type: 'text', text: 'hi' }] } }, spoofPeer),
    ).rejects.toThrow('owner-person is an owner, never a peer');
    const spoofLocalPeer: Origin = { kind: 'peer', principal: { id: 'me', labels: [] }, evidence: 'device_only', via: 'module:probe', adapter: 'probe' };
    await expect(
      k.lanes.input('s1', { inputId: 'i2', origin: spoofLocalPeer, content: [{ type: 'text', text: 'hi' }], replyRoute: null, channelContext: {} }),
    ).rejects.toThrow('me is an owner, never a peer');

    // Modules must never grant owner standing or map a channel user to an owner principal via setExtraIdentities.
    expect(() =>
      k.router.setExtraIdentities([{ channel: 'fake', channelUserId: 'u_stranger', principal: 'spoof-owner', labels: ['owner'] }]),
    ).toThrow(/extra identities never carry the owner label/);
    expect(() =>
      k.router.setExtraIdentities([{ channel: 'fake', channelUserId: 'u_stranger', principal: 'owner-person', labels: ['guest'] }]),
    ).toThrow(/cannot map to owner principal owner-person/);
  });

  it('defaults local.principal from effective owners (never a demoted policy.owners[0]), handles non-owner local.principal, multiple owners, host expiry/demotion, and peer client owner checks #FD-4 #ID-10', () => {
    const dir = tmp('aio-owner-cfg-');

    // 1. Omitted local.principal with demoted policy.owners[0] falls back to local:owner, never re-granting owner to the demoted id.
    const demotedCfg = resolveConfig(
      {
        dataDir: dir,
        cwd: dir,
        policy: { owners: ['card-bot:u_demoted'] },
        identities: [{ channel: 'card-bot', channelUserId: 'u_demoted', principal: 'card-bot:u_demoted', labels: ['family'] }],
      },
      { env: {}, baseDir: dir, cwd: dir },
    );
    expect(demotedCfg.local.principal).toEqual({ id: 'local:owner', labels: ['owner'] });

    // 2. Omitted local.principal with remapped owner uses the mapped owner principal, not the stale raw channel id.
    const remappedCfg = resolveConfig(
      {
        dataDir: dir,
        cwd: dir,
        policy: { owners: ['card-bot:u_owner_1'] },
        identities: [
          { channel: 'card-bot', channelUserId: 'u_owner_1', principal: 'owner-person', labels: ['family', 'owner'] },
          { channel: 'other-bot', channelUserId: 'u_owner_1_alt', principal: 'owner-person', labels: ['owner'] },
          { channel: 'other-bot', channelUserId: 'u_owner_2', principal: 'second-owner', labels: ['owner'] },
        ],
      },
      { env: {}, baseDir: dir, cwd: dir },
    );
    expect(remappedCfg.local.principal).toEqual({ id: 'owner-person', labels: ['owner'] });
    expect(ownerPrincipalsOf([ownerIdentities(remappedCfg.policy.owners), remappedCfg.identities])).toEqual(['owner-person', 'second-owner']);

    // 3. Router.ownerPrincipals() respects host table demotion and expiresAt expiry.
    let now = 1000;
    const router = new Router({
      agents: [{ name: 'default', sessionPrefix: '' }],
      defaultAgent: 'default',
      config: {
        version: 'config',
        bindings: [],
        identities: [
          { channel: 'card-bot', channelUserId: 'u_owner_1', principal: 'owner-person', labels: ['owner'] },
          { channel: 'card-bot', channelUserId: 'u_owner_2', principal: 'second-owner', labels: ['owner'] },
        ],
      },
      now: () => now,
    });
    router.setHostConnected(true);
    router.putHostTable({
      version: 'h1',
      bindings: [],
      identities: [
        // Demote u_owner_1 while host table is active, and add host-owner.
        { channel: 'card-bot', channelUserId: 'u_owner_1', principal: 'owner-person', labels: ['family'] },
        { channel: 'card-bot', channelUserId: 'u_host', principal: 'host-owner', labels: ['owner'] },
      ],
      expiresAt: 2000,
    });
    expect(router.ownerPrincipals()).toEqual(['second-owner', 'host-owner']);
    now = 2000; // Expired: config owners restored, host-owner gone.
    expect(router.ownerPrincipals()).toEqual(['owner-person', 'second-owner']);

    // 4. External MCP & peer client config resolution uses effective owner principals (identities + local.principal, respecting demotion).
    const mkCtx = (raw: Record<string, unknown>) => ({
      substitute: (v: string) => (v === 'env:TOK' ? '0123456789abcdef0123456789abcdef' : v),
      path: (p: string) => p,
      valueAt: (dotted: string) => dotted.split('.').reduce<unknown>((acc, k) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[k] : undefined), raw),
      fail: (msg: string): never => {
        throw new Error(msg);
      },
    });
    // Identities-mapped owner principal is rejected as a peer client principal.
    expect(() =>
      resolvePeerClients(
        'acp',
        { c1: { token: 'env:TOK', scopes: ['read'], principal: 'external:boss' } },
        mkCtx({ identities: [{ channel: 'fake', channelUserId: 'u1', principal: 'external:boss', labels: ['owner'] }] }),
      ),
    ).toThrow(/is an owner/);
    // local.principal carrying owner label is also rejected as a peer client principal.
    expect(() =>
      resolveExternalMcp(
        { clients: { c1: { token: 'env:TOK', scopes: ['read'], principal: 'external:local-owner' } } },
        mkCtx({ local: { principal: 'external:local-owner', labels: ['owner'] } }),
      ),
    ).toThrow(/is an owner/);
    // local.principal WITHOUT owner label is not treated as an owner, nor is a demoted policy.owners entry.
    expect(
      resolvePeerClients(
        'acp',
        { c1: { token: 'env:TOK', scopes: ['read'], principal: 'external:demoted' } },
        mkCtx({
          policy: { owners: ['external:demoted'] },
          identities: [{ channel: 'external', channelUserId: 'demoted', principal: 'external:demoted', labels: ['guest'] }],
          local: { principal: 'external:demoted', labels: ['guest'] },
        }),
      ),
    ).toHaveLength(1);
  });
});
