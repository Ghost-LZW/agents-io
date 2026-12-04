import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeHarness, fakeEnvelope } from '@agents-io/testkit';
import type { BodyOf, InboundEnvelope, InputRecord, SessionEvent } from '@agents-io/protocol';
import { Hub, Ingress, Lane, Router, SqliteSessionLog, defaultPolicy, ownersTable, type EmitSource, type ProducingTurn, type SessionPolicy } from '../src/index.js';
import { RUN, until } from './helpers.js';

/*
 * The kernel seams of the agent mailbox (docs/design/agent-mailbox §9.1, §9.3): a channel whose
 * senders are all other parties' agents (`ChannelCaps.agentSenders`, applied by the ingress after
 * `Policy.identify`), and `redispatch(..., { on: "context" })`.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** The mailbox channel as the gateway binds it: platform evidence (a valid token), declared senders, all agents. */
const MAILBOX: EmitSource = { channel: 'mailbox', account: 'me', evidence: ['platform_signed', 'none'], declaresSender: true, agentSenders: true };
/** The same channel without the cap. */
const PLAIN: EmitSource = { ...MAILBOX, agentSenders: false };

/** A letter from pal `bob` as the mailbox channel emits it (§7.1). */
function letter(o: { id?: string; hop?: number; evidence?: 'platform_signed' | 'none'; declared?: string } = {}): InboundEnvelope {
  return fakeEnvelope({
    id: o.id ?? `in/bob/lt_${Math.random().toString(36).slice(2)}`,
    channel: 'mailbox',
    account: 'me',
    conversation: { id: 'bob', kind: 'dm' },
    sender: { channelUserId: 'bob', displayName: "Bob's agent", isBot: true, evidence: o.evidence ?? 'platform_signed', declared: o.declared ?? 'mailbox:bob', cause: { hop: o.hop ?? 1, chain: 'c_theirs' } },
    replyRoute: { channel: 'mailbox', account: 'me', conversationId: 'bob' },
    admission: 'dispatch',
    text: 'When does 2.4 ship?',
  });
}

/**
 * An ingress over a router whose identity map says `mailbox:bob` is the owner (the worst a config
 * can do), lanes on a FakeHarness, and an optional embedder `identify`.
 */
function world(o: { identify?: SessionPolicy['identify']; sent?: Map<string, ProducingTurn>; path?: string; maxHops?: number } = {}) {
  const log = new SqliteSessionLog(o.path ? { path: o.path } : {});
  const hub = new Hub(log);
  const policy: SessionPolicy = defaultPolicy({ owners: ['fake:alice'], run: RUN });
  const turns: InputRecord[][] = [];
  const harness = new FakeHarness(async (t) => {
    turns.push(t.inputs);
    t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
  });
  const lanes = new Map<string, Lane>();
  const lane = (k: string) => {
    let l = lanes.get(k);
    if (!l) lanes.set(k, (l = new Lane({ sessionKey: k, harness, hub, policy, thinkingHeadline: null, loopGuard: { maxHops: o.maxHops ?? 8, pair: { maxTurns: 10 } } })));
    return l;
  };
  const config = ownersTable({ owners: ['fake:alice'], agent: 'default' });
  // An identity entry that maps the pal to a member with the owner label: the cap must win over it.
  config.identities.push({ channel: 'mailbox', channelUserId: 'bob', principal: 'fake:alice', labels: ['owner'] });
  const router = new Router({ agents: [{ name: 'default', sessionPrefix: '' }], defaultAgent: 'default', config, db: log.db });
  const undispatched: { env: InboundEnvelope; input: InputRecord }[] = [];
  const ingress = new Ingress({
    policy: { ...policy, identify: o.identify ?? (async (a) => router.identify(a)) },
    lanes: lane,
    router,
    hub,
    recover: (ch, id) => o.sent?.get(`${ch}/${id}`),
    onUndispatched: (a) => void undispatched.push({ env: a.env, input: a.input }),
  });
  const close = async () => {
    await Promise.all([...lanes.values()].map((l) => l.whenIdle()));
    await Promise.all([...lanes.values()].map((l) => l.close()));
    router.close();
    log.close();
  };
  return { log, lanes, lane, turns, router, ingress, undispatched, close, events: (k: string) => log.read(k, 0) };
}

const admitted = (evs: SessionEvent[]) => evs.filter((e) => e.body.t === 'input.admitted').map((e) => e.body as BodyOf<'input.admitted'>);

describe('ChannelCaps.agentSenders, applied after identify', () => {
  it('a sender on an agentSenders channel is an agent, principal its declared with label agent, even when an identity entry maps it to the owner #ID-7 #MB-1', async () => {
    const w = world();
    const r = await w.ingress.accept(letter(), MAILBOX);
    expect(r.origin).toMatchObject({ kind: 'agent', principal: { id: 'mailbox:bob', labels: ['agent'] }, declared: 'mailbox:bob', evidence: 'platform_signed' });
    expect(r.origin!.self).toBeUndefined();
    // No default rule dispatches another party's DM: the module places it (onUndispatched).
    expect(r.action).toBe('drop');
    expect(w.undispatched.map((u) => u.input.origin.principal?.id)).toEqual(['mailbox:bob']);
    // Without a declared identity the principal is nobody's, never a mapped member's.
    const anon = await w.ingress.accept({ ...letter(), sender: { channelUserId: 'bob', isBot: true, evidence: 'platform_signed' } }, MAILBOX);
    expect(anon.origin).toMatchObject({ kind: 'agent', principal: null });
    // The same envelope on a channel without the cap: the identity map decides (here, wrongly, the owner).
    const plain = await w.ingress.accept(letter(), PLAIN);
    expect(plain.origin!.principal).toMatchObject({ id: 'fake:alice', labels: ['owner'] });
    await w.close();
  });

  it("an embedder's Policy.identify that answers person and owner for every sender cannot make a mailbox sender the owner #ID-7 #MB-1", async () => {
    const w = world({ identify: async () => ({ kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] } }) });
    const r = await w.ingress.accept(letter(), MAILBOX);
    expect(r.origin).toMatchObject({ kind: 'agent', principal: { id: 'mailbox:bob', labels: ['agent'] } });
    expect(r.origin!.principal!.labels).not.toContain('owner');
    await w.close();
  });

  it("a declared id outside the channel's namespace (the owner's principal) is no principal, so it can never be the owner a request asks #ID-7", async () => {
    const w = world();
    // A bridge that says agentSenders in its hello declares the owner's id.
    const r = await w.ingress.accept(letter({ declared: 'fake:alice' }), MAILBOX);
    expect(r.origin).toMatchObject({ kind: 'agent', principal: null, declared: 'fake:alice' });
    // The bare prefix is not an id either.
    expect((await w.ingress.accept(letter({ declared: 'mailbox:' }), MAILBOX)).origin!.principal).toBeNull();
    await w.close();
  });

  it('its cause is basis declared only with platform evidence; the same envelope on a channel without the cap is basis none #ID-7', async () => {
    const w = world();
    expect((await w.ingress.accept(letter({ hop: 2 }), MAILBOX)).explanation!.cause).toEqual({ peer: 'mailbox:bob', basis: 'declared', hop: 2, chain: 'c_theirs' });
    expect((await w.ingress.accept(letter({ hop: 2, evidence: 'none' }), MAILBOX)).explanation!.cause).toEqual({ peer: 'mailbox:bob', basis: 'none' });
    // Without the cap the identity map's person has no cause at all; a bot not in agentAccounts is basis none.
    const w2 = world({ identify: async () => ({ kind: 'agent', principal: null }) });
    expect((await w2.ingress.accept(letter({ hop: 2 }), PLAIN)).explanation!.cause).toEqual({ peer: 'mailbox:bob', basis: 'none' });
    await w.close();
    await w2.close();
  });

  it('an id the outbound index knows is still the pal\'s, never self: echo recovery is off on such a channel #ID-7 #MB-5', async () => {
    const env = letter({ id: 'out/bob/lt_x/1' });
    const sent = new Map<string, ProducingTurn>([['mailbox/out/bob/lt_x/1', { from: { agent: 'default', sessionKey: 'mailbox:bob' }, turnId: 't1' }]]);
    const w = world({ sent });
    const r = await w.ingress.accept(env, MAILBOX);
    expect(r.origin).toMatchObject({ kind: 'agent', principal: { id: 'mailbox:bob' } });
    expect(r.origin!.self).toBeUndefined();
    await w.close();
  });

  it('a letter past maxHops is context with loopGuard, never a turn #IN-8 #MB-3', async () => {
    const w = world({ maxHops: 3 });
    const r = await w.ingress.accept(letter({ hop: 4 }), MAILBOX);
    const item = { cursor: 0, channelRef: 'channel:mailbox/x', account: 'me', bindingId: 'mailbox', input: w.undispatched[0]!.input, envelope: r.envelope!, receivedAt: Date.now() };
    const placed = await w.ingress.redispatch(item, { by: 'mailbox', session: { key: 'mailbox:bob' } });
    expect(placed).toMatchObject({ ok: true, outcome: { result: { ok: true, disposition: 'observe_only' } } });
    await new Promise((res) => setTimeout(res, 20));
    expect(w.turns).toEqual([]);
    expect(admitted(w.events('mailbox:bob'))[0]!.input!.channelContext.loopGuard).toBeDefined();
    await w.close();
  });
});

describe('redispatch on context', () => {
  it('records context in the session it names, handed to the next turn once, also across a restart #IN-6', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aio-agent-senders-'));
    dirs.push(dir);
    const path = join(dir, 'log.sqlite');
    let w = world({ path });
    const r = await w.ingress.accept({ ...letter({ id: 'in/bob/lt_note' }), admission: 'observe' }, MAILBOX);
    const item = { cursor: 0, channelRef: 'channel:mailbox/in/bob/lt_note', account: 'me', bindingId: 'mailbox', input: w.undispatched[0]!.input, envelope: r.envelope!, receivedAt: Date.now() };
    const first = await w.ingress.redispatch(item, { by: 'mailbox', session: { key: 'home' }, on: 'context' });
    expect(first).toMatchObject({ ok: true, delivery: { on: 'context', sessionKey: 'home' }, inputId: `${item.input.inputId}~r0` });
    expect(admitted(w.events('home'))).toMatchObject([{ inputId: `${item.input.inputId}~r0`, disposition: 'observe_only' }]);
    expect(w.turns).toEqual([]);
    await w.close();

    // A restart: placing the same item again is the lane's duplicate; the next turn gets it once.
    w = world({ path });
    const again = await w.ingress.redispatch(item, { by: 'mailbox', session: { key: 'home' }, on: 'context' });
    expect(again).toMatchObject({ ok: true, outcome: { result: { ok: true, disposition: 'duplicate' } } });
    await w.lane('home').command({ type: 'input', sessionKey: 'home', input: { inputId: 'q1', origin: { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'platform_signed', via: 'fake:default:c1', adapter: 'fake' }, content: [{ type: 'text', text: 'anything new?' }], replyRoute: null, channelContext: {} }, mode: 'queue' });
    await until(() => w.turns.length === 1);
    expect(w.turns[0]!.map((i) => i.inputId)).toEqual([`${item.input.inputId}~r0`, 'q1']);
    expect(w.turns[0]![0]!.channelContext.context).toBe(true);
    await w.lane('home').command({ type: 'input', sessionKey: 'home', input: { inputId: 'q2', origin: { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'platform_signed', via: 'fake:default:c1', adapter: 'fake' }, content: [{ type: 'text', text: 'and now?' }], replyRoute: null, channelContext: {} }, mode: 'queue' });
    await until(() => w.turns.length === 2);
    expect(w.turns[1]!.map((i) => i.inputId)).toEqual(['q2']);
    await w.close();
  });
});
