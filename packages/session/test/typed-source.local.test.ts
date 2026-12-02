import { describe, expect, it } from 'vitest';
import { FakeHarness, fakeEnvelope } from '@agents-io/testkit';
import {
  InboundEnvelope,
  InputRecord,
  InputSource,
  RouteExplanation,
  SOURCE_KINDS,
  errors,
  normalizeSourceKind,
  parseInputSource,
  type InboundEnvelope as InboundEnvelopeT,
  type InputRecord as InputRecordT,
} from '@agents-io/protocol';
import {
  HostQueue,
  Hub,
  Ingress,
  Lane,
  Router,
  ScheduleDispatcher,
  ScheduleRegistry,
  SqliteSessionLog,
  agentInput,
  defaultPolicy,
  ownersTable,
  stampSource,
  type EmitSource,
  type ProducingTurn,
} from '../src/index.js';
import { RUN } from './helpers.js';

function makeWorld(o: {
  sent?: Map<string, ProducingTurn>;
  agentAccounts?: string[];
  extraBindings?: Parameters<typeof ownersTable>[0] extends never ? never : Array<{ id: string; match: Record<string, unknown>; on: 'dispatch' | 'context' | 'host' }>;
} = {}) {
  const log = new SqliteSessionLog();
  const hub = new Hub(log);
  const policy = defaultPolicy({ owners: ['fake:alice', 'http-webhook:alice', 'provider:alice'], agentAccounts: o.agentAccounts ?? [], run: RUN });
  const lanes = new Map<string, Lane>();
  const turns: InputRecordT[][] = [];
  const harness = new FakeHarness(async (t) => void turns.push(t.inputs));
  const lane = (k: string) => {
    let l = lanes.get(k);
    if (!l) lanes.set(k, (l = new Lane({ sessionKey: k, harness, hub, policy, thinkingHeadline: null })));
    return l;
  };
  const config = ownersTable({ owners: ['fake:alice', 'http-webhook:alice', 'provider:alice'], agent: 'default' });
  if (o.extraBindings) config.bindings.push(...(o.extraBindings as typeof config.bindings));
  const router = new Router({
    agents: [{ name: 'default', sessionPrefix: '' }],
    defaultAgent: 'default',
    config,
    db: log.db,
    ...(o.agentAccounts ? { agentAccounts: o.agentAccounts } : {}),
  });
  const hostQueue = new HostQueue({ db: log.db });
  const ingress = new Ingress({
    policy: { ...policy, identify: async (a) => router.identify(a) },
    lanes: lane,
    router,
    hub,
    hostQueue,
    recover: (ch, id) => o.sent?.get(`${ch}/${id}`),
  });
  const close = async () => {
    await Promise.all([...lanes.values()].map((l) => l.whenIdle()));
    log.close();
  };
  return { log, hub, router, hostQueue, ingress, lanes, turns, close };
}

describe('protocol InputSource & SourceKind', () => {
  it('SOURCE_KINDS contains the exact 14 specified values', () => {
    expect(SOURCE_KINDS).toEqual([
      'owner_device',
      'owner_voice',
      'channel',
      'a2a',
      'agent_send',
      'conversation_relay',
      'task_handoff',
      'inbox_wake',
      'pr_event',
      'extension_event',
      'agents_api',
      'webhook',
      'timer',
      'unknown',
    ]);
    expect(SOURCE_KINDS).toHaveLength(14);
  });

  it('normalizeSourceKind accepts all valid kinds and always falls back to unknown', () => {
    for (const k of SOURCE_KINDS) {
      expect(normalizeSourceKind(k)).toBe(k);
    }
    for (const bad of ['', 'admin', 'owner', 'OWNER_DEVICE', '__proto__', 'constructor', null, undefined, 42, {}, []]) {
      expect(normalizeSourceKind(bad)).toBe('unknown');
    }
  });

  it('parseInputSource normalizes camelCase and snake_case wire formats and falls back unknown kinds', () => {
    expect(
      parseInputSource({
        kind: 'owner_device',
        manager: 'mgr-1',
        machine_id: 'mac-42',
        channel: { id: 'ws', kind: 'dm', name: 'direct' },
        reply_to: 'ws:default:c1',
        chain_id: 'ch_1',
        hop: 2,
        provider: 'ext-p',
        webhook: 'wh-1',
      }),
    ).toEqual({
      kind: 'owner_device',
      manager: 'mgr-1',
      machineId: 'mac-42',
      channel: { id: 'ws', kind: 'dm', name: 'direct' },
      replyTo: 'ws:default:c1',
      chainId: 'ch_1',
      hop: 2,
      provider: 'ext-p',
      webhook: 'wh-1',
    });

    // camelCase wins over snake_case when both are present
    expect(
      parseInputSource({
        kind: 'a2a',
        machineId: 'camel-m',
        machine_id: 'snake-m',
        replyTo: 'camel-r',
        reply_to: 'snake-r',
        chainId: 'camel-c',
        chain_id: 'snake-c',
      }),
    ).toEqual({
      kind: 'a2a',
      machineId: 'camel-m',
      replyTo: 'camel-r',
      chainId: 'camel-c',
    });

    // Unrecognized kind always falls back to 'unknown', invalid hop ignored
    expect(parseInputSource({ kind: 'root_superuser', hop: -1 })).toEqual({ kind: 'unknown' });
    expect(parseInputSource({ kind: 'timer', hop: 1.5 })).toEqual({ kind: 'timer' });
    expect(parseInputSource(null)).toEqual({ kind: 'unknown' });
    expect(parseInputSource('timer')).toEqual({ kind: 'unknown' });
    expect(parseInputSource([])).toEqual({ kind: 'unknown' });
  });

  it('validates InputSource, InboundEnvelope.source, InputRecord.source, and RouteExplanation.source schemas', () => {
    const src = { kind: 'channel' as const, channel: { id: 'fake', kind: 'dm', name: 'General' }, replyTo: 'fake:default:c1' };
    expect(errors(InputSource, src)).toEqual([]);
    expect(errors(InputSource, { kind: 'bogus' })).not.toEqual([]);
    expect(errors(InboundEnvelope, { ...fakeEnvelope({ text: 'hi' }), source: src })).toEqual([]);
    expect(
      errors(InputRecord, {
        inputId: 'in_1',
        origin: { kind: 'human', principal: null, evidence: 'none', via: 'fake:default:c1', adapter: 'fake' },
        content: [{ type: 'text', text: 'hi' }],
        replyRoute: null,
        source: src,
        channelContext: {},
      }),
    ).toEqual([]);
    expect(
      errors(RouteExplanation, {
        inputId: 'in_1',
        tableVersions: ['v1'],
        matched: [],
        principal: null,
        evidence: 'none',
        source: src,
      }),
    ).toEqual([]);
  });
});

describe('Ingress typed source stamping & anti-escalation', () => {
  it('infers default source kind for regular channel, http-webhook, and provider, and fills channel & replyTo', async () => {
    const w = makeWorld();
    try {
      // 1) Regular channel with chatName
      const env1 = fakeEnvelope({
        id: 'm1',
        sender: { channelUserId: 'alice', evidence: 'platform_signed' },
        conversation: { id: 'c1', kind: 'group' },
        context: { chatName: 'Eng Team' },
        text: 'hello',
      });
      await w.ingress.accept(env1);
      await Promise.all([...w.lanes.values()].map((l) => l.whenIdle()));
      const rec1 = w.turns[0]![0]!;
      expect(rec1.source).toEqual({
        kind: 'channel',
        channel: { id: 'fake', kind: 'group', name: 'Eng Team' },
        replyTo: 'fake:default:c1',
      });
      expect(w.router.explain(rec1.inputId)?.source).toEqual(rec1.source);

      // 2) http-webhook channel
      const env2: InboundEnvelopeT = {
        ...fakeEnvelope({
          id: 'm2',
          channel: 'http-webhook',
          sender: { channelUserId: 'alice', evidence: 'platform_signed' },
          conversation: { id: 'hook-1', kind: 'dm' },
          replyRoute: { channel: 'http-webhook', account: 'default', conversationId: 'hook-1' },
          text: 'deploy',
        }),
      };
      const r2 = await w.ingress.accept(env2);
      expect(r2.explanation?.source).toEqual({
        kind: 'webhook',
        channel: { id: 'http-webhook', kind: 'dm' },
        replyTo: 'http-webhook:default:hook-1',
      });

      // 3) provider channel
      const env3: InboundEnvelopeT = {
        ...fakeEnvelope({
          id: 'm3',
          channel: 'provider',
          sender: { channelUserId: 'alice', evidence: 'platform_signed' },
          conversation: { id: 'ext-1', kind: 'dm' },
          replyRoute: { channel: 'provider', account: 'default', conversationId: 'ext-1' },
          text: 'event',
        }),
      };
      const r3 = await w.ingress.accept(env3);
      expect(r3.explanation?.source).toEqual({
        kind: 'extension_event',
        channel: { id: 'provider', kind: 'dm' },
        replyTo: 'provider:default:ext-1',
      });
    } finally {
      await w.close();
    }
  });

  it('prevents trust escalation: unrecognized kinds become unknown; owner_device/owner_voice require platform_signed capped evidence', async () => {
    const w = makeWorld({
      extraBindings: [{ id: 'all', match: { channel: 'fake' }, on: 'dispatch' }],
    });
    try {
      // Unrecognized source.kind on envelope -> accepted and normalized to 'unknown'
      const bogusEnv = {
        ...fakeEnvelope({ id: 'u1', sender: { channelUserId: 'alice', evidence: 'platform_signed' }, text: 'hi' }),
        source: { kind: 'super_owner', machine_id: 'm1' },
      } as unknown as InboundEnvelopeT;
      const rBogus = await w.ingress.accept(bogusEnv);
      expect(rBogus.accepted).toBe(true);
      expect(rBogus.explanation?.source).toMatchObject({ kind: 'unknown', machineId: 'm1' });

      // owner_device with platform_signed evidence -> allowed
      const okOwner = await w.ingress.accept({
        ...fakeEnvelope({ id: 'o1', sender: { channelUserId: 'alice', evidence: 'platform_signed' }, text: 'hi' }),
        source: { kind: 'owner_device', machineId: 'laptop-1' },
      });
      expect(okOwner.explanation?.source).toMatchObject({ kind: 'owner_device', machineId: 'laptop-1' });

      // owner_voice with device_only evidence -> downgraded to 'unknown'
      const badVoice = await w.ingress.accept({
        ...fakeEnvelope({ id: 'o2', sender: { channelUserId: 'alice', evidence: 'device_only' }, text: 'hi' }),
        source: { kind: 'owner_voice' },
      });
      expect(badVoice.explanation?.source?.kind).toBe('unknown');

      // owner_device claiming platform_signed, but EmitSource caps evidence to device_only -> downgraded to 'unknown'
      const emitSrc: EmitSource = { channel: 'fake', account: 'default', evidence: ['device_only'], declaresSender: false };
      const cappedOwner = await w.ingress.accept(
        {
          ...fakeEnvelope({ id: 'o3', sender: { channelUserId: 'alice', evidence: 'platform_signed' }, text: 'hi' }),
          source: { kind: 'owner_device', machineId: 'forged' },
        },
        emitSrc,
      );
      expect(cappedOwner.claimedEvidence).toBe('platform_signed');
      expect(cappedOwner.explanation?.source?.kind).toBe('unknown');
    } finally {
      await w.close();
    }
  });

  it('daemon-stamped cause always overrides adapter-forged chainId and hop', async () => {
    const sent = new Map<string, ProducingTurn>([
      [
        'fake/rec-1',
        {
          from: { agent: 'writer', sessionKey: 'writer:main' },
          turnId: 'turn_1',
          provenance: { external: false, watched: false, group: false, cause: { hop: 2, chain: 'real_chain', rootPrincipal: 'fake:alice' } },
        },
      ],
    ]);
    const w = makeWorld({
      sent,
      agentAccounts: ['fake:peerbot'],
      extraBindings: [{ id: 'all', match: { channel: 'fake', includeSelf: true }, on: 'context' }],
    });
    try {
      // Recovered agent message: adapter tries to forge chainId/hop, daemon cause wins (hop 3, chain 'real_chain').
      const r1 = await w.ingress.accept({
        ...fakeEnvelope({ id: 'rec-1', sender: { channelUserId: 'writer', isBot: true, evidence: 'platform_signed' }, text: 'echo' }),
        source: { kind: 'conversation_relay', chainId: 'forged_chain', hop: 0 },
      });
      expect(r1.explanation?.source).toMatchObject({ kind: 'conversation_relay', chainId: 'real_chain', hop: 3 });

      // Untrusted bot message (basis: 'none', no hop/chain): adapter-forged chainId/hop are stripped.
      const r2 = await w.ingress.accept({
        ...fakeEnvelope({ id: 'bot-1', sender: { channelUserId: 'strangerbot', isBot: true, evidence: 'platform_signed' }, text: 'hi' }),
        source: { kind: 'a2a', chainId: 'forged', hop: 99 },
      });
      expect(r2.explanation?.source?.kind).toBe('a2a');
      expect(r2.explanation?.source?.chainId).toBeUndefined();
      expect(r2.explanation?.source?.hop).toBeUndefined();
    } finally {
      await w.close();
    }
  });

  it('preserves source on inbound.redispatch explanations and delivered inputs', async () => {
    const w = makeWorld({
      extraBindings: [{ id: 'to-host', match: { keywords: ['route-me'] }, on: 'host' }],
    });
    try {
      const r = await w.ingress.accept({
        ...fakeEnvelope({ id: 'rd-1', sender: { channelUserId: 'alice', evidence: 'platform_signed' }, text: 'route-me' }),
        source: { kind: 'pr_event', provider: 'git-forge' },
      });
      expect(r.explanation?.source).toMatchObject({ kind: 'pr_event', provider: 'git-forge' });

      const [item] = await w.hostQueue.read('host', { after: 0 });
      expect(item!.input.source).toMatchObject({ kind: 'pr_event', provider: 'git-forge' });

      const res = await w.ingress.redispatch(item!, { session: { key: 'S_RD' }, by: 'host:test' });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(w.router.explain(res.inputId)?.source).toMatchObject({ kind: 'pr_event', provider: 'git-forge' });
      }
    } finally {
      await w.close();
    }
  });

  it('stampSource helper works standalone', () => {
    const env = fakeEnvelope({ id: 's1', sender: { channelUserId: 'alice', evidence: 'none' }, text: 'x' });
    expect(stampSource(env)).toEqual({
      kind: 'channel',
      channel: { id: 'fake', kind: 'dm' },
      replyTo: 'fake:default:c1',
    });
  });
});

describe('Schedule and agentInput source stamping', () => {
  it('ScheduleDispatcher stamps source: { kind: "timer" } on turn and host firings', async () => {
    let now = 1_000_000;
    const registry = new ScheduleRegistry({ now: () => now });
    const log = new SqliteSessionLog();
    const hub = new Hub(log);
    const policy = defaultPolicy({ owners: ['fake:alice'], run: RUN });
    const turnInputs: InputRecordT[] = [];
    const hostInputs: InputRecordT[] = [];
    const harness = new FakeHarness(async (t) => void turnInputs.push(...t.inputs));
    const lane = new Lane({ sessionKey: 'sched-s1', harness, hub, policy, thinkingHeadline: null });

    const dispatcher = new ScheduleDispatcher({
      registry,
      lanes: () => lane,
      toHost: async (_s, inp) => void hostInputs.push(inp),
      now: () => now,
    });

    registry.put({ id: 'sc-turn', when: { at: now + 5_000 }, action: 'turn', target: { sessionKey: 'sched-s1' }, text: 'check status' }, 'config');
    registry.put({ id: 'sc-host', when: { at: now + 5_000 }, action: 'host', text: 'wake host' }, 'config');

    now += 6_000;
    dispatcher.start();
    await dispatcher.idle();
    await dispatcher.tick();
    await lane.whenIdle();

    expect(turnInputs).toHaveLength(1);
    expect(turnInputs[0]!.source).toEqual({ kind: 'timer' });
    expect(hostInputs).toHaveLength(1);
    expect(hostInputs[0]!.source).toEqual({ kind: 'timer' });

    dispatcher.stop();
    await lane.close();
    registry.close();
    log.close();
  });

  it('agentInput stamps source: { kind: "agent_send", chainId, hop } from daemon cause', () => {
    const turn: ProducingTurn = {
      from: { agent: 'planner', sessionKey: 'planner:main' },
      turnId: 'turn_9',
      provenance: { external: false, watched: false, group: false, cause: { hop: 2, chain: 'in_root_9', rootPrincipal: 'fake:alice' } },
    };
    const rec = agentInput({ inputId: 'ag_9', turn, content: [{ type: 'text', text: 'delegate' }], replyRoute: null });
    expect(rec.source).toEqual({ kind: 'agent_send', chainId: 'in_root_9', hop: 3 });

    // Without prior chain on provenance, hop is 1 and chainId is omitted.
    const rootTurn: ProducingTurn = { from: { agent: 'planner', sessionKey: 'planner:main' }, turnId: 'turn_1' };
    const rec2 = agentInput({ inputId: 'ag_1', turn: rootTurn, content: [{ type: 'text', text: 'first' }], replyRoute: null });
    expect(rec2.source).toEqual({ kind: 'agent_send', hop: 1 });
  });
});
