import { describe, expect, it } from 'vitest';
import { SessionCreateAnswer, SessionCreateArgs, errors, type ModuleManifest, type Origin, type PlacementMachine } from '@agents-io/protocol';
import { FEATURES, ModuleRegistry, clientKeyOrigin } from '@agents-io/kernel';
import type { FakeTurnScript } from '@agents-io/testkit';
import { builtinModules } from '../src/bundle.js';
import { daemon, type World } from './helpers.js';

/*
 * Feature `session.create.dispatcher` (decision 86, EX-9): a caller that knows its dispatcher only as a harness
 * session id and/or a terminal pane (a scheduler that recorded who asked it) names it on `session.create`;
 * agents-io resolves it to one session it knows and records it as the new session's dispatcher, so the tree of who
 * leads whom has the edge. And (HX-13, decision 68) a prompt typed at a followed terminal is the owner's: the
 * session's upstream stays the owner, not `non_owner_starter`.
 */

const AGENTS = { coder: { harness: 'claude-code' } };
const OWNER: Origin = { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'device_only', via: 'test', adapter: 'test' };
const STRANGER: Origin = { kind: 'human', principal: { id: 'p_stranger', labels: [] }, evidence: 'device_only', via: 'stranger', adapter: 'chat' };
const SCHEDULER = clientKeyOrigin('scheduler');

const script: FakeTurnScript = async (t) => {
  t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
};

const world = () => daemon({ raw: { agents: AGENTS, defaultAgent: 'coder', topicTitles: { enabled: false } }, script });

/** A terminal agent a person opened by hand in a pane, followed by the host (`session.bound` with `observe`). */
function followTerminal(w: World, sessionKey: string, nativeId: string, pane: string, machine?: string): void {
  if (machine !== undefined) {
    w.gw.hub.append(sessionKey, {
      ts: Date.now(),
      level: 'headline',
      audience: 'status',
      durability: 'durable',
      visibility: 'participants',
      body: { t: 'session.placed', agent: 'coder', machine, kind: 'claude-code', instance: 'cc' },
    });
  }
  w.gw.hub.append(sessionKey, {
    ts: Date.now(),
    level: 'headline',
    audience: 'status',
    durability: 'durable',
    visibility: 'participants',
    body: {
      t: 'session.bound',
      nativeId,
      observe: { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', where: 'terminal', pane: { mux: 'herdr', id: pane } },
    },
  });
}

/** A prompt typed at that terminal, as the lane records it (HX-13). */
function typeAtTerminal(w: World, sessionKey: string, id: string, text: string): void {
  w.gw.hub.append(sessionKey, {
    ts: Date.now(),
    turnId: `o:${id}`,
    level: 'headline',
    audience: 'status',
    durability: 'durable',
    visibility: 'participants',
    body: {
      t: 'input.admitted',
      inputId: `user:${id}:0`,
      disposition: 'new_turn',
      input: {
        inputId: `user:${id}:0`,
        origin: { kind: 'human', principal: null, evidence: 'none', via: `terminal:${sessionKey}`, adapter: 'terminal' },
        content: [{ type: 'text', text }],
        replyRoute: null,
        channelContext: {},
      },
    },
  });
}

type Created = { sessionKey: string; created: boolean; dispatcher?: { state: string; sessionKey?: string } };
async function create(w: World, args: Omit<SessionCreateArgs, 'agent'> & { opId: string }, origin: Origin): Promise<Created> {
  const r = await w.gw.createSession({ agent: 'coder', ...args }, origin);
  if (!r.ok) throw new Error(`${r.code}: ${r.message}`);
  return r.value as Created;
}

describe('session.create dispatcher hint (decision 86) #EX-9', () => {
  it('is in the protocol and advertised #EX-9', () => {
    expect(FEATURES).toContain('session.create.dispatcher');
    expect(errors(SessionCreateArgs, { agent: 'coder', dispatcher: { nativeId: 'n-1', pane: 'w1:p3', machine: 'laptop' } })).toEqual([]);
    expect(errors(SessionCreateArgs, { agent: 'coder', dispatcher: { nativeId: 'n-1', extra: true } })).not.toEqual([]);
    expect(errors(SessionCreateAnswer, { sessionKey: 's:coder:x', created: true, checked: true, dispatcher: { state: 'recorded', sessionKey: 'observe:m/n-1' } })).toEqual([]);
  });

  it("a hand-opened terminal the owner typed into has the owner as upstream (decision 68), in the resolution and the listing #SI-11 #IR-1", async () => {
    const w = await world();
    const c = await w.client();
    followTerminal(w, 'observe:m1/lead-native', 'm1/lead-native', 'w1:p36');
    typeAtTerminal(w, 'observe:m1/lead-native', 'u1', 'be the lead of this direction');
    expect(w.gw.resolveSessionUpstream('observe:m1/lead-native')).toEqual({ kind: 'owner', basis: 'starter' });
    const listed = w.gw.sessions().find((s) => s.sessionKey === 'observe:m1/lead-native');
    expect(listed?.upstream).toEqual({ kind: 'owner', basis: 'starter' });
    // Another session's terminal line, or a person the host cannot name in a chat, still makes it shared.
    w.gw.hub.append('observe:m1/other', {
      ts: Date.now(),
      level: 'headline',
      audience: 'status',
      durability: 'durable',
      visibility: 'participants',
      body: {
        t: 'input.admitted',
        inputId: 'x:1',
        disposition: 'new_turn',
        input: { inputId: 'x:1', origin: { kind: 'human', principal: null, evidence: 'none', via: 'terminal:observe:m1/lead-native', adapter: 'terminal' }, content: [{ type: 'text', text: 'hi' }], replyRoute: null, channelContext: {} },
      },
    });
    expect(w.gw.resolveSessionUpstream('observe:m1/other')).toEqual({ kind: 'none', reason: 'non_owner_starter' });
  });

  it("a worker a scheduler's client key starts sits under the session that dispatched it, matched by native id and/or pane, to any depth; unknown keeps today's root #EX-9 #SI-11", async () => {
    const w = await world();
    const c = await w.client();
    w.gw.clientKeys.issue('scheduler', { scopes: ['sessions:create', 'sessions:read'] });
    followTerminal(w, 'observe:m1/lead-native', 'm1/lead-native', 'w1:p36');
    typeAtTerminal(w, 'observe:m1/lead-native', 'u1', 'lead');

    // By native id (the harness's own session id, without the machine prefix) and pane.
    const worker = await create(w, { opId: 'run-1', title: 'worker', dispatcher: { nativeId: 'lead-native', pane: 'w1:p36' } }, SCHEDULER);
    expect(worker.dispatcher).toEqual({ state: 'recorded', sessionKey: 'observe:m1/lead-native' });
    expect(w.gw.resolveSessionUpstream(worker.sessionKey, { ignoreCallerWaiting: true })).toEqual({ kind: 'agent', sessionKey: 'observe:m1/lead-native', basis: 'dispatch' });
    const listed = w.gw.sessions().find((s) => s.sessionKey === worker.sessionKey);
    expect(listed?.upstream).toEqual({ kind: 'agent', sessionKey: 'observe:m1/lead-native', basis: 'dispatch' });
    expect((await c.dispatched({ by: 'observe:m1/lead-native' })).dispatches.map((d) => d.target.sessionKey)).toEqual([worker.sessionKey]);

    // By pane alone; and the worker, once followed, dispatches in turn (depth 2).
    const byPane = await create(w, { opId: 'run-2', dispatcher: { pane: 'w1:p36' } }, SCHEDULER);
    expect(byPane.dispatcher).toEqual({ state: 'recorded', sessionKey: 'observe:m1/lead-native' });
    w.gw.hub.append(worker.sessionKey, {
      ts: Date.now(),
      level: 'headline',
      audience: 'status',
      durability: 'durable',
      visibility: 'participants',
      body: { t: 'session.bound', nativeId: 'm1/worker-native', harness: 'claude-code' },
    });
    const grandchild = await create(w, { opId: 'run-3', dispatcher: { nativeId: 'worker-native' } }, SCHEDULER);
    expect(grandchild.dispatcher).toEqual({ state: 'recorded', sessionKey: worker.sessionKey });
    expect(w.gw.resolveSessionUpstream(grandchild.sessionKey, { ignoreCallerWaiting: true })).toEqual({ kind: 'agent', sessionKey: worker.sessionKey, basis: 'dispatch' });

    // Unknown: nothing recorded, today's root.
    const root = await create(w, { opId: 'run-4', dispatcher: { nativeId: 'nobody-knows', pane: 'w9:p9' } }, SCHEDULER);
    expect(root.dispatcher).toEqual({ state: 'unknown' });
    expect((await c.dispatched({ of: root.sessionKey })).dispatches).toEqual([]);
    expect(w.gw.resolveSessionUpstream(root.sessionKey, { ignoreCallerWaiting: true })).toEqual({ kind: 'none', reason: 'non_owner_starter' });
    // Without a hint: as before.
    const plain = await create(w, { opId: 'run-5' }, SCHEDULER);
    expect(plain.dispatcher).toBeUndefined();
    expect(w.gw.resolveSessionUpstream(plain.sessionKey, { ignoreCallerWaiting: true })).toEqual({ kind: 'none', reason: 'non_owner_starter' });

    // An owner's create may name any session it knows, by key too.
    const owned = await create(w, { opId: 'own-1', dispatcher: { session: 'observe:m1/lead-native' } }, OWNER);
    expect(owned.dispatcher).toEqual({ state: 'recorded', sessionKey: 'observe:m1/lead-native' });
  });

  it('a principal that is not the owner never makes a session it does not hold the upstream of what it starts, nor attributes a session it did not start #EX-9', async () => {
    const w = await world();
    const c = await w.client();
    followTerminal(w, 'observe:m1/lead-native', 'm1/lead-native', 'w1:p36');

    // A stranger naming the owner's session: not allowed, nothing recorded, the create goes on.
    const s = await create(w, { opId: 'st-1', dispatcher: { nativeId: 'lead-native' } }, STRANGER);
    expect(s.dispatcher).toEqual({ state: 'not_allowed' });
    expect((await c.dispatched({ of: s.sessionKey })).dispatches).toEqual([]);
    // Its own session, though, it may name.
    const own = await create(w, { opId: 'st-2', dispatcher: { session: s.sessionKey } }, STRANGER);
    expect(own.dispatcher).toEqual({ state: 'recorded', sessionKey: s.sessionKey });

    // An agent session names only itself.
    const agentB: Origin = { kind: 'agent', principal: { id: `session:${s.sessionKey}`, labels: [] }, evidence: 'daemon', via: `session:${s.sessionKey}`, adapter: 'agent' };
    const fromAgent = await create(w, { opId: 'ag-1', dispatcher: { nativeId: 'lead-native' } }, agentB);
    expect(fromAgent.dispatcher).toEqual({ state: 'not_allowed' });
    expect(w.gw.resolveSessionUpstream(fromAgent.sessionKey)).toEqual({ kind: 'agent', sessionKey: s.sessionKey, basis: 'dispatch' });

    // A client key may not name a session the owner does not hold (here the stranger's).
    const k = await create(w, { opId: 'k-1', dispatcher: { session: s.sessionKey } }, SCHEDULER);
    expect(k.dispatcher).toEqual({ state: 'not_allowed' });

    // Only a session the create makes is attributed: naming an existing key is refused and records nothing.
    const again = await w.gw.createSession({ agent: 'coder', opId: 'k-2', sessionKey: s.sessionKey, dispatcher: { session: 'observe:m1/lead-native' } }, SCHEDULER);
    expect(again.ok).toBe(false);
    expect((await c.dispatched({ of: s.sessionKey })).dispatches).toEqual([]);
  });
  it('a hint is filtered by pane and machine whatever the branch, only a live session is named, and not_allowed gives no key #EX-9', async () => {
    const w = await world();
    followTerminal(w, 'observe:m1/lead-native', 'm1/lead-native', 'w1:p3', 'm1');
    followTerminal(w, 'observe:m2/other-native', 'm2/other-native', 'w1:p3', 'm2');
    // 1. The same pane id on two machines: machine decides; a wrong pane or machine finds none, also for a native id found once.
    expect((await create(w, { opId: 'f-1', dispatcher: { pane: 'w1:p3', machine: 'm2' } }, OWNER)).dispatcher).toEqual({ state: 'recorded', sessionKey: 'observe:m2/other-native' });
    expect((await create(w, { opId: 'f-2', dispatcher: { pane: 'w1:p3' } }, OWNER)).dispatcher).toEqual({ state: 'unknown' });
    expect((await create(w, { opId: 'f-3', dispatcher: { nativeId: 'lead-native', pane: 'w9:p9' } }, OWNER)).dispatcher).toEqual({ state: 'unknown' });
    expect((await create(w, { opId: 'f-4', dispatcher: { nativeId: 'lead-native', machine: 'm2' } }, OWNER)).dispatcher).toEqual({ state: 'unknown' });
    expect((await create(w, { opId: 'f-5', dispatcher: { nativeId: 'lead-native', pane: 'w1:p3', machine: 'm1' } }, OWNER)).dispatcher).toEqual({ state: 'recorded', sessionKey: 'observe:m1/lead-native' });
    // 2. An ended session cannot be named by key.
    w.gw.hub.append('observe:m2/other-native', {
      ts: Date.now(),
      level: 'headline',
      audience: 'status',
      durability: 'durable',
      visibility: 'participants',
      body: { t: 'notice', code: 'session_ended', message: 'closed' },
    });
    expect((await create(w, { opId: 'e-1', dispatcher: { session: 'observe:m2/other-native' } }, OWNER)).dispatcher).toEqual({ state: 'unknown' });
    // 3. not_allowed carries no key (the answer must not tell a stranger what exists).
    const s = await create(w, { opId: 'n-1', dispatcher: { nativeId: 'lead-native' } }, STRANGER);
    expect(s.dispatcher).toEqual({ state: 'not_allowed' });
  });

  /**
   * A test placement module standing in for the executors module: one fixture executor named `bob`, as
   * `machines()` (and so `aio executor list`) would report it from its last join — an id the config names it by,
   * a hostname (`bob.tail4df840.ts.net`) and an address (`10.42.1.122`) neither equal to that id.
   */
  function worldWithExecutor() {
    const manifest: ModuleManifest = {
      id: 'test-placement',
      kind: 'feature',
      setup: () => ({
        start: async () => {},
        placement: {
          machines: (): PlacementMachine[] => [{ name: 'bob', self: false, state: 'ready', kinds: [], hostname: 'bob.tail4df840.ts.net', address: '10.42.1.122' }],
        },
      }),
    };
    return daemon({
      raw: { agents: AGENTS, defaultAgent: 'coder', topicTitles: { enabled: false } },
      script,
      moduleRegistry: new ModuleRegistry([...builtinModules.modules, manifest]),
    });
  }

  it("a machine hint names a session by its executor's hostname or address too, case-insensitively and with or without the domain, not only its configured id #EX-9", async () => {
    const w = await worldWithExecutor();
    // A hand-opened Claude Code session on executor `bob`, its native id the harness's own (a UUID, no machine prefix needed since it is bound as-is).
    followTerminal(w, 's:xm:jhash7zc2hhr', '456833c2-6743-4ed6-b273-0c402d8cdf21', 'wS:p36', 'bob');
    typeAtTerminal(w, 's:xm:jhash7zc2hhr', 'u1', 'hi');

    // By the executor id itself: unchanged from before.
    expect((await create(w, { opId: 'h-1', dispatcher: { nativeId: '456833c2-6743-4ed6-b273-0c402d8cdf21', machine: 'bob' } }, OWNER)).dispatcher).toEqual({
      state: 'recorded',
      sessionKey: 's:xm:jhash7zc2hhr',
    });
    // By its full hostname, its hostname's short form, upper-cased, and its address — all the same executor.
    for (const hint of ['bob.tail4df840.ts.net', 'BOB.TAIL4DF840.TS.NET', '10.42.1.122']) {
      expect((await create(w, { opId: `h-${hint}`, dispatcher: { nativeId: '456833c2-6743-4ed6-b273-0c402d8cdf21', machine: hint } }, OWNER)).dispatcher).toEqual({
        state: 'recorded',
        sessionKey: 's:xm:jhash7zc2hhr',
      });
    }
    // By pane alone, the same hostname hint.
    expect((await create(w, { opId: 'h-pane', dispatcher: { pane: 'wS:p36', machine: 'bob.tail4df840.ts.net' } }, OWNER)).dispatcher).toEqual({
      state: 'recorded',
      sessionKey: 's:xm:jhash7zc2hhr',
    });
    // A hostname naming a different executor (none here) finds nothing.
    expect((await create(w, { opId: 'h-miss', dispatcher: { nativeId: '456833c2-6743-4ed6-b273-0c402d8cdf21', machine: 'alice.example.ts.net' } }, OWNER)).dispatcher).toEqual({ state: 'unknown' });
  });
});
