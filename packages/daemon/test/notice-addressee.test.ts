import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import type { IoItemRecord, KernelContext, ModuleManifest, Origin, SessionEvent } from '@agents-io/protocol';
import { LocalClient, ModuleRegistry } from '@agents-io/kernel';
import { FakeChannel } from '@agents-io/testkit';
import { builtinModules } from '../src/bundle.js';
import { cli } from './cli-helpers.js';
import { cleanups, daemon, tmp, until, type World } from './helpers.js';

/*
 * Comprehensive E2E tests for `notice-addressee` (Decision 66; docs/design/notice-addressee/README.md):
 *  - Item 1: Direct-upstream notice addressing (hosted owner, followed terminal -> owner like hosted
 *            (decision 68), watched observed -> owner, agent-dispatched -> parent agent, orphaned -> nobody,
 *            explicit operator inbox rule, requests & tell-to-owner untouched).
 *  - Item 2: Harness-started subagents / side-chains via generic parent/sessionKind signals +
 *            burst of 20 failing subagent conversations reaching ONLY their parent and all recorded.
 *  - Item 3: Unified item record (`io.items`, `items.list`, `KernelContext.items`, `aio items` CLI),
 *            every item kind, pagination + cursor tie-breaking, filters, strict owner/host ACLs,
 *            and persistence across daemon restart.
 *  - Item 4: Channel account isolation — unmatched channel messages & webhooks go to nobody,
 *            are recorded in `items.list --nobody`, and never enter the owner's inbox.
 */

async function asyncUntil<T>(fn: () => Promise<T | undefined | false>, ms = 4000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function connectSessionClient(w: World, sessionKey: string, agent: string): Promise<LocalClient> {
  const minted = w.gw.sessionTokens.mint({
    hostId: 'h_aaaaaaaaaaaaaaaa',
    sessionKey,
    agent,
    machineId: null,
    bid: null,
  });
  const client = await LocalClient.connect(w.config.socketPath, { token: minted.token });
  cleanups.push(() => client.close());
  return client;
}

function appendObservedTurnFailure(
  w: World,
  sessionKey: string,
  turnId: string,
  opts: { parent?: string; sessionKind?: 'subagent'; nativeId?: string; errorCode?: string } = {},
): void {
  const ts = Date.now();
  w.gw.hub.append(sessionKey, {
    ts,
    level: 'headline',
    audience: 'status',
    durability: 'durable',
    visibility: 'participants',
    body: {
      t: 'session.bound',
      nativeId: opts.nativeId ?? `local/${sessionKey}`,
      observe: {
        input: 'none',
        answers: 'none',
        interrupt: 'keys',
        fidelity: 'transcript',
        where: 'terminal',
        ...(opts.parent !== undefined ? { parent: opts.parent } : {}),
        ...(opts.sessionKind !== undefined ? { sessionKind: opts.sessionKind } : {}),
        note: 'observed test session',
      },
    },
  });
  w.gw.hub.append(sessionKey, {
    ts: ts + 1,
    turnId,
    level: 'headline',
    audience: 'status',
    durability: 'durable',
    visibility: 'participants',
    body: { t: 'turn.started', turnId, inputIds: [`in:${turnId}`] },
  });
  w.gw.hub.append(sessionKey, {
    ts: ts + 2,
    turnId,
    level: 'headline',
    audience: 'status',
    durability: 'durable',
    visibility: 'participants',
    body: {
      t: 'turn.completed',
      turnId,
      status: 'failed',
      error: { code: opts.errorCode ?? 'tool_error', message: 'internal failure' },
    },
  });
}

describe('notice-addressee (Items 1-4 & 6)', () => {
  it('Item 1: routes notices strictly to direct upstream (owner hosted, observed->owner like hosted, watched->owner, agent-dispatched->parent, orphaned->nobody, explicit inbox rule, tell & requests untouched) #IR-1 #WN-9', async () => {
    const w = await daemon({
      raw: {
        agents: {
          chat: { harness: 'claude-code' },
          worker: { harness: 'claude-code' },
        },
        defaultAgent: 'chat',
        feed: {
          routes: [
            {
              id: 'legacy-alert',
              when: ['failed'],
              to: { channel: 'fake', account: 'default', conversationId: 'owner-alerts' },
              push: 'immediate',
            },
          ],
        },
      },
      script: async (t) => {
        const text = t.inputs.flatMap((i) => i.content).map((b) => (b.type === 'text' ? b.text : '')).join(' ');
        if (text.includes('FAIL_NOW')) {
          throw new Error('boom');
        }
        t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
      },
    });
    const c = await w.client();
    expect(await c.features()).toContain('io.items');

    // 1a. A terminal the owner opened and the host follows is addressed like a hosted session (decision 68):
    // with no wait, dispatch or parent its starter (the owner at it) is upstream, so failure + stalled reach
    // the owner's inbox and the failure is pushed on the legacy channel route.
    expect(w.gw.resolveSessionUpstream('observe:term-unwatched')).toEqual({ kind: 'owner', basis: 'starter' });
    appendObservedTurnFailure(w, 'observe:term-unwatched', 't-obs-1');
    expect(w.gw.resolveSessionUpstream('observe:term-unwatched')).toEqual({ kind: 'owner', basis: 'starter' });
    w.gw.hub.append('observe:term-unwatched', {
      ts: Date.now() + 10,
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      visibility: 'participants',
      body: { t: 'session.state', state: 'stalled' },
    });

    const obsItems = await asyncUntil(async () => {
      const r = await c.itemsList({ sessionKey: 'observe:term-unwatched', kind: 'notice' });
      return r.items.length >= 2 ? r.items : undefined;
    });
    expect(obsItems.map((i) => i.code)).toEqual(expect.arrayContaining(['turn.failed', 'session.stalled']));
    expect(obsItems.some((i) => i.wentToNobody)).toBe(false);
    expect(obsItems.every((i) => i.upstream?.kind === 'owner')).toBe(true);
    const obsNotices = await asyncUntil(async () => {
      const r = await c.noticesRead({ all: true });
      const mine = r.notices.filter((n) => n.child === 'observe:term-unwatched');
      return mine.length >= 2 ? mine : undefined;
    });
    expect(obsNotices.map((n) => (n.block.event === 'notice' ? n.block.code : n.block.event))).toEqual(
      expect.arrayContaining(['turn.failed', 'session.stalled']),
    );
    await asyncUntil(async () => w.chat.sent.some((m) => m.route.conversationId === 'owner-alerts'));

    // Counter-cases keep their addressee: an isolated or shared followed terminal has no owner starter.
    w.gw.hub.append('observe:fake:group:shared-term', {
      ts: Date.now(),
      level: 'headline',
      audience: 'status',
      durability: 'durable',
      visibility: 'participants',
      body: {
        t: 'session.bound',
        nativeId: 'local/shared-term',
        observe: { input: 'none', answers: 'none', interrupt: 'keys', fidelity: 'transcript', where: 'terminal', note: 'shared' },
      },
    });
    expect(w.gw.resolveSessionUpstream('observe:fake:group:shared-term')).toEqual({ kind: 'none', reason: 'non_owner_starter' });
    (w.gw as unknown as { setSessionIsolatedPosture(key: string, isolated: boolean): void }).setSessionIsolatedPosture(
      'observe:isolated-term',
      true,
    );
    expect(w.gw.resolveSessionUpstream('observe:isolated-term')).toEqual({ kind: 'none', reason: 'non_owner_starter' });

    // 1b. Watched observed session -> owner registers wait.add -> failure arrives in owner inbox!
    w.gw.hub.append('observe:term-watched', {
      ts: Date.now(),
      level: 'headline',
      audience: 'status',
      durability: 'durable',
      visibility: 'participants',
      body: {
        t: 'session.bound',
        nativeId: 'local/term-watched',
        observe: { input: 'none', answers: 'none', interrupt: 'keys', fidelity: 'transcript', where: 'terminal', note: 'watched' },
      },
    });
    await c.waitAdd({ child: { sessionKey: 'observe:term-watched' }, events: ['turn', 'finished', 'needs_you'], until: 'end' });
    appendObservedTurnFailure(w, 'observe:term-watched', 't-obs-w1');
    const watchedNotices = await asyncUntil(async () => {
      const r = await c.noticesRead({ all: true });
      return r.notices.some((n) => n.child === 'observe:term-watched') ? r.notices : undefined;
    });
    expect(watchedNotices.some((n) => n.child === 'observe:term-watched')).toBe(true);

    // 1c. Hosted owner-started session failure -> owner inbox + items.list shows inbox delivery
    await c.input('chat:owner-1', 'FAIL_NOW');
    await asyncUntil(async () => {
      const r = await c.noticesRead({ all: true });
      return r.notices.some((n) => n.child === 'chat:owner-1');
    });
    const hostedFailItems = (await c.itemsList({ sessionKey: 'chat:owner-1', kind: 'notice' })).items;
    expect(hostedFailItems.some((i) => i.code === 'turn.failed' && !i.wentToNobody && i.destinations.some((d) => d.kind === 'inbox'))).toBe(true);

    // 1d. Agent-dispatched child session failure -> routed ONLY to dispatching parent agent, NOT owner inbox!
    await c.input('chat:parent', 'hello parent');
    await asyncUntil(async () => w.gw.sessionExists('chat:parent'));
    w.gw.dispatches.record({
      kind: 'session',
      by: { sessionKey: 'chat:parent' },
      target: { sessionKey: 'worker:child-1' },
      waiter: { session: 'chat:parent' },
    });
    await c.input('worker:child-1', 'FAIL_NOW');
    // Hosted parent receives direct WN-3 rule system input in its session log!
    const parentEvents = await asyncUntil(async () => {
      const evs = w.gw.hub.log.read('chat:parent', 0);
      return evs.some(
        (ev) =>
          ev.body.t === 'input.admitted' &&
          ev.body.input?.origin?.adapter === 'rule' &&
          ev.body.input.content.some((b) => b.type === 'text' && b.text.includes('worker:child-1')),
      )
        ? evs
        : undefined;
    });
    expect(parentEvents.length).toBeGreaterThan(0);
    // Owner inbox must NOT receive the agent-dispatched child failure!
    const allOwnerNotices = (await c.noticesRead({ all: true })).notices;
    expect(allOwnerNotices.some((n) => n.child === 'worker:child-1')).toBe(false);
    // Recorded in items.list with destination agent:chat:parent
    const childItems = (await c.itemsList({ sessionKey: 'worker:child-1', kind: 'notice' })).items;
    expect(
      childItems.some(
        (i) =>
          i.code === 'turn.failed' &&
          !i.wentToNobody &&
          i.destinations.some((d) => d.kind === 'agent' && d.sessionKey === 'chat:parent'),
      ),
    ).toBe(true);

    // 1d'. A followed terminal another agent dispatched resolves to that agent, never to the owner (decision 66):
    //      the one resolution puts the dispatch record before the starter for every session.
    w.gw.dispatches.record({
      kind: 'session',
      by: { sessionKey: 'chat:parent' },
      target: { sessionKey: 'observe:term-dispatched' },
      waiter: { session: 'chat:parent' },
    });
    appendObservedTurnFailure(w, 'observe:term-dispatched', 't-obs-disp');
    expect(w.gw.resolveSessionUpstream('observe:term-dispatched')).toEqual({ kind: 'agent', sessionKey: 'chat:parent', basis: 'dispatch' });
    const dispatchedItems = await asyncUntil(async () => {
      const items = (await c.itemsList({ sessionKey: 'observe:term-dispatched', kind: 'notice' })).items;
      return items.some((i) => i.code === 'turn.failed') ? items : undefined;
    });
    expect(
      dispatchedItems.some(
        (i) => i.code === 'turn.failed' && i.destinations.some((d) => d.kind === 'agent' && d.sessionKey === 'chat:parent'),
      ),
    ).toBe(true);
    expect(dispatchedItems.some((i) => i.destinations.some((d) => d.kind === 'inbox'))).toBe(false);
    expect((await c.noticesRead({ all: true })).notices.some((n) => n.child === 'observe:term-dispatched')).toBe(false);

    // 1e. Orphaned dispatch (wait stopped) -> session_ended does NOT resurrect stopped waiter; goes to nobody!
    const orphanWait = await c.waitAdd({ child: { sessionKey: 'worker:orphan' }, waiter: { session: 'chat:parent' }, until: 'end' });
    w.gw.dispatches.record({
      kind: 'session',
      by: { sessionKey: 'chat:parent' },
      target: { sessionKey: 'worker:orphan' },
      waitId: orphanWait.id,
      waiter: { session: 'chat:parent' },
    });
    await c.waitRemove(orphanWait.id);
    w.gw.hub.append('worker:orphan', {
      ts: Date.now() + 50,
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      visibility: 'participants',
      body: { t: 'notice', code: 'session_ended', message: 'orphan done' },
    });
    // Give hub listeners a tick and verify parent did NOT receive an ended notice for the orphaned child
    await new Promise((r) => setTimeout(r, 80));
    const afterOrphanEvents = w.gw.hub.log.read('chat:parent', 0);
    expect(
      afterOrphanEvents.some(
        (ev) =>
          ev.body.t === 'input.admitted' &&
          ev.body.input?.content.some((b) => b.type === 'text' && b.text.includes('worker:orphan')),
      ),
    ).toBe(false);

    // 1f. Explicit operator inbox rule for observed failures -> routes to owner inbox
    await c.rulesAdd({
      id: 'watch-observed-failures',
      on: ['failed'],
      when: { sessions: ['observe:explicit-optin'] },
      steps: [{ after: '0s', target: { kind: 'inbox' }, standing: 'observe' }],
    });
    appendObservedTurnFailure(w, 'observe:explicit-optin', 't-obs-optin');
    await asyncUntil(async () => {
      const r = await c.noticesRead({ all: true });
      return r.notices.some((n) => n.child === 'observe:explicit-optin');
    });

    // 1g. Tell letter to owner still arrives in owner inbox!
    const tellRes = await c.tell({ target: 'owner', line: 'Letter to owner still arrives' });
    expect(tellRes.delivery).toBe('delivered');
    await asyncUntil(async () => {
      const r = await c.noticesRead({ all: true });
      return r.notices.some((n) => n.block.event === 'notice' && n.block.code === 'tell' && n.block.text.includes('Letter to owner'));
    });
  });

  it('a hosted session that reports stalled is told to its upstream like a followed terminal, and a waiter covering needs_you gets needs_you alone (decision 68) #WN-2 #IR-1', async () => {
    const w = await daemon({
      raw: { agents: { chat: { harness: 'claude-code' }, worker: { harness: 'claude-code' } }, defaultAgent: 'chat' },
    });
    const c = await w.client();
    const stall = (sessionKey: string) =>
      w.gw.hub.append(sessionKey, {
        ts: Date.now() + 10,
        level: 'detail',
        audience: 'status',
        durability: 'durable',
        visibility: 'participants',
        body: { t: 'session.state', state: 'stalled' },
      });
    const stalledItems = async (sessionKey: string) =>
      (await c.itemsList({ sessionKey, kind: 'notice' })).items.filter((i) => i.code === 'session.stalled');
    const ruleInputsAbout = (parent: string, child: string) =>
      w.gw.hub.log
        .read(parent, 0)
        .filter(
          (ev) =>
            ev.body.t === 'input.admitted' &&
            ev.body.input?.origin?.adapter !== 'local' &&
            ev.body.input?.content.some((b) => b.type === 'text' && b.text.includes(child)),
        );

    // Owner upstream: a hosted session the owner started.
    await c.input('chat:hosted-stall', 'hello');
    await asyncUntil(async () => w.gw.sessionExists('chat:hosted-stall'));
    expect(w.gw.resolveSessionUpstream('chat:hosted-stall')).toEqual({ kind: 'owner', basis: 'starter' });
    stall('chat:hosted-stall');
    const ownerItems = await asyncUntil(async () => {
      const items = await stalledItems('chat:hosted-stall');
      return items.length > 0 ? items : undefined;
    });
    expect(ownerItems).toHaveLength(1);
    expect(ownerItems[0]!.upstream?.kind).toBe('owner');
    expect(ownerItems[0]!.wentToNobody).toBe(false);
    expect(ownerItems[0]!.destinations.some((d) => d.kind === 'inbox')).toBe(true);
    await asyncUntil(async () =>
      (await c.noticesRead({ all: true })).notices.some(
        (n) => n.child === 'chat:hosted-stall' && n.block.event === 'notice' && n.block.code === 'session.stalled',
      ),
    );

    // Agent upstream: a hosted child an agent dispatched.
    await c.input('chat:parent', 'hello parent');
    await asyncUntil(async () => w.gw.sessionExists('chat:parent'));
    w.gw.dispatches.record({ kind: 'session', by: { sessionKey: 'chat:parent' }, target: { sessionKey: 'worker:stall-child' }, waiter: { session: 'chat:parent' } });
    await c.input('worker:stall-child', 'hello child');
    await asyncUntil(async () => w.gw.sessionExists('worker:stall-child'));
    stall('worker:stall-child');
    const agentItems = await asyncUntil(async () => {
      const items = await stalledItems('worker:stall-child');
      return items.length > 0 ? items : undefined;
    });
    expect(agentItems).toHaveLength(1);
    expect(agentItems[0]!.destinations.some((d) => d.kind === 'agent' && d.sessionKey === 'chat:parent')).toBe(true);
    expect(agentItems[0]!.destinations.some((d) => d.kind === 'inbox')).toBe(false);
    await asyncUntil(async () => ruleInputsAbout('chat:parent', 'worker:stall-child').length > 0);

    // An owner waiter covering needs_you: its needs_you, and no second inbox notice.
    await c.input('chat:hosted-waited', 'hello');
    await asyncUntil(async () => w.gw.sessionExists('chat:hosted-waited'));
    await c.waitAdd({ child: { sessionKey: 'chat:hosted-waited' }, events: ['needs_you'], until: 'end' });
    stall('chat:hosted-waited');
    const waited = await asyncUntil(async () => {
      const mine = (await c.noticesRead({ all: true })).notices.filter((n) => n.child === 'chat:hosted-waited');
      return mine.length > 0 ? mine : undefined;
    });
    await new Promise((r) => setTimeout(r, 80));
    const waitedAll = (await c.noticesRead({ all: true })).notices.filter((n) => n.child === 'chat:hosted-waited');
    expect(waited[0]!.block).toEqual(expect.objectContaining({ event: 'agent.needs_you', request: null, state: 'stalled' }));
    expect(waitedAll).toHaveLength(1);
    expect(await stalledItems('chat:hosted-waited')).toEqual([]);

    // An agent waiter covering needs_you: its needs_you comes through its wait, and no session.stalled notice.
    await c.input('worker:stall-waited', 'hello child');
    await asyncUntil(async () => w.gw.sessionExists('worker:stall-waited'));
    await c.waitAdd({ child: { sessionKey: 'worker:stall-waited' }, waiter: { session: 'chat:parent' }, events: ['needs_you'], until: 'end' });
    stall('worker:stall-waited');
    const waitedItem = await asyncUntil(async () =>
      (await c.itemsList({ sessionKey: 'worker:stall-waited', kind: 'notice' })).items.find((i) => i.code === 'needs_you'),
    );
    expect(waitedItem.destinations).toEqual([expect.objectContaining({ kind: 'agent', sessionKey: 'chat:parent', mode: 'wait' })]);
    await new Promise((r) => setTimeout(r, 80));
    expect(await stalledItems('worker:stall-waited')).toEqual([]);
    expect((await c.noticesRead({ all: true })).notices.some((n) => n.child === 'worker:stall-waited')).toBe(false);
  });

  it('Item 2: burst of 20 failing harness-spawned subagents reaches ONLY their parent (zero owner inbox/channel) and ALL 20 are recorded & pageable in items.list; untracked subagent goes to nobody #EX-9 #IR-1', async () => {
    const w = await daemon({
      raw: {
        agents: { chat: { harness: 'claude-code' } },
        defaultAgent: 'chat',
        feed: {
          routes: [
            {
              id: 'owner-channel-all-fails',
              when: ['failed'],
              to: { channel: 'fake', account: 'default', conversationId: 'owner-dm' },
              push: 'immediate',
            },
          ],
        },
      },
    });
    const c = await w.client();

    // Parent session (observed with nativeId `local/parent-native-001`) + active listener so we can inspect what reaches parent
    const parentKey = 'observe:parent-main';
    w.gw.hub.append(parentKey, {
      ts: Date.now(),
      level: 'headline',
      audience: 'status',
      durability: 'durable',
      visibility: 'participants',
      body: {
        t: 'session.bound',
        nativeId: 'local/parent-native-001',
        observe: { input: 'none', answers: 'none', interrupt: 'keys', fidelity: 'transcript', where: 'terminal', note: 'parent' },
      },
    });
    await c.listenAdd({ target: parentKey, via: 'wait', kinds: ['request', 'session', 'tell'] });

    // Burst of 20 failing subagents pointing to parent via generic `parent` + `sessionKind: 'subagent'`
    // (10 referencing parent by bare nativeId `parent-native-001`, 10 via DispatchStore subagent record)
    const BURST = 20;
    for (let i = 0; i < BURST; i++) {
      const subKey = `observe:subagent-${String(i).padStart(2, '0')}`;
      if (i < 10) {
        appendObservedTurnFailure(w, subKey, `t-sub-${i}`, {
          parent: 'parent-native-001',
          sessionKind: 'subagent',
          nativeId: `local/sub-${i}`,
        });
      } else {
        w.gw.dispatches.record({
          kind: 'subagent',
          by: { sessionKey: parentKey },
          target: { sessionKey: subKey },
          waiter: null,
        });
        appendObservedTurnFailure(w, subKey, `t-sub-${i}`, {
          nativeId: `local/sub-${i}`,
        });
      }
    }

    // Plus 1 subagent whose parent is NOT tracked anywhere -> MUST go to nobody, NEVER owner inbox!
    appendObservedTurnFailure(w, 'observe:subagent-untracked', 't-sub-untracked', {
      parent: 'nonexistent-parent-999',
      sessionKind: 'subagent',
      nativeId: 'local/sub-untracked',
    });

    // Wait for all 21 outcomes to be recorded in items.list
    await asyncUntil(async () => {
      const all: IoItemRecord[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await c.itemsList({ kind: 'notice', limit: 7, ...(cursor ? { cursor } : {}) });
        all.push(...page.items);
        if (!page.hasMore || !page.nextCursor) break;
        cursor = page.nextCursor;
      }
      const subFailures = all.filter((it) => it.code === 'turn.failed' && it.sessionKey?.startsWith('observe:subagent-'));
      return subFailures.length >= BURST + 1 ? subFailures : undefined;
    });

    // 1. ZERO notices in owner's inbox!
    expect((await c.noticesRead({ all: true })).notices).toHaveLength(0);
    // 2. ZERO messages pushed to owner's channel!
    expect(w.chat.sent.filter((m) => m.route.conversationId === 'owner-dm')).toHaveLength(0);

    // 3. ALL 20 tracked subagents routed strictly to `parentKey` (and verified via cursor pagination of size 7)
    const paged: IoItemRecord[] = [];
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const page = await c.itemsList({ kind: 'notice', limit: 7, ...(cursor ? { cursor } : {}) });
      pages++;
      paged.push(...page.items);
      if (!page.hasMore || !page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(pages).toBeGreaterThanOrEqual(3);
    // Verify no duplicate IDs across pages
    expect(new Set(paged.map((i) => i.id)).size).toBe(paged.length);

    for (let i = 0; i < BURST; i++) {
      const subKey = `observe:subagent-${String(i).padStart(2, '0')}`;
      const rec = paged.find((it) => it.sessionKey === subKey && it.code === 'turn.failed');
      expect(rec, `missing record for ${subKey}`).toBeDefined();
      expect(rec!.wentToNobody).toBe(false);
      expect(rec!.upstream).toEqual({ kind: 'agent', sessionKey: parentKey, basis: 'subagent_parent' });
      expect(rec!.destinations.some((d) => d.kind === 'agent' && d.sessionKey === parentKey)).toBe(true);
      expect(rec!.destinations.some((d) => d.kind === 'inbox')).toBe(false);
    }

    // 4. Untracked subagent went strictly to nobody (`untracked_parent`), never owner inbox
    const untrackedRec = paged.find((it) => it.sessionKey === 'observe:subagent-untracked');
    expect(untrackedRec).toBeDefined();
    expect(untrackedRec!.wentToNobody).toBe(true);
    expect(untrackedRec!.upstream).toEqual({ kind: 'none', reason: 'untracked_parent' });
    expect(untrackedRec!.destinations).toEqual([expect.objectContaining({ kind: 'nobody', reason: 'untracked_parent' })]);

    // 5. Parent's listen queue actually received the subagent failure items
    const deliveredToParent = await c.listenNext({ target: parentKey, max: 50 });
    expect(deliveredToParent.items.length).toBeGreaterThan(0);
    expect(deliveredToParent.items.every((it) => it.target === parentKey)).toBe(true);
  });

  it('Items 3 & 4: unified io.items records every kind, isolates unmatched channel/webhook messages from owner inbox, enforces strict ACLs, works via KernelContext.items & aio items CLI, and persists across restart #ID-10 #PB-1 #PB-7 #RF-23', async () => {
    const dir = tmp('aio-items-e2e-');
    let modCtx: KernelContext | undefined;
    const liveItems: IoItemRecord[] = [];
    const probeModule: ModuleManifest = {
      id: 'items-probe',
      kind: 'feature',
      needs: ['kernel:items'],
      config: {
        section: 'itemsProbe',
        defaultEnabled: true,
        schema: {
          ownerBy: Type.Optional(Type.Array(Type.Object({ user: Type.Optional(Type.String()) }))),
        },
        resolve: (raw) => raw as Record<string, unknown>,
      },
      setup(ctx) {
        modCtx = ctx;
        return {
          start() {
            const ownerOrigin: Origin = {
              kind: 'human',
              principal: { id: 'fake:alice', labels: ['owner'] },
              evidence: 'platform_signed',
              via: 'fake:default:dm',
              by: { user: 'alice' },
            };
            ctx.items?.onChange(ownerOrigin, (item) => {
              liveItems.push(item);
            });
          },
        };
      },
    };

    const webhookChan = new FakeChannel('hooks');
    const isolatedChan = new FakeChannel('isolated-chan');
    const raw = {
      dataDir: dir,
      itemsProbe: { ownerBy: [{ user: 'alice' }] },
      policy: {
        owners: ['fake:alice'],
        strangers: 'drop',
        timerMinSeconds: 0.01,
      },
      rules: [
        {
          id: 'req-rem',
          on: ['request'],
          steps: [
            { after: '0s', target: { kind: 'inbox' }, standing: 'answer' },
            { after: 40, target: { kind: 'channel', channel: 'fake', account: 'default', conversationId: 'owner-rem' }, standing: 'answer' },
          ],
        },
      ],
      local: { principal: 'me' },
      agents: {
        chat: { harness: 'claude-code' },
      },
      defaultAgent: 'chat',
      backends: {
        ext: {},
      },
      bindings: [
        {
          id: 'owner-dm',
          match: { channel: 'fake', account: 'default', principal: 'fake:alice' },
          on: 'dispatch',
          agent: 'chat',
          session: 'per-conversation',
        },
        {
          id: 'drop-spam',
          match: { channel: 'isolated-chan', keywords: ['spam'] },
          on: 'drop',
        },
      ],
    };

    const w1 = await daemon({
      dir,
      raw,
      moreChannels: [webhookChan, isolatedChan],
      moduleRegistry: new ModuleRegistry([...builtinModules.modules.map((m) => m.manifest), probeModule]),
      script: async (t) => {
        const text = t.inputs.flatMap((i) => i.content).map((b) => (b.type === 'text' ? b.text : '')).join(' ');
        if (text.includes('ASK_APPROVAL')) {
          t.emit({
            t: 'request.opened',
            requestId: 'req-items-1',
            kind: 'tool_approval',
            title: 'Run deploy script',
            risk: { writes: true },
            requireHuman: true,
            allowedDecisions: ['allow_once', 'deny'],
            allowAlways: false,
            defaultDeny: true,
          });
          await t.waitDecision('req-items-1');
          t.emit({ t: 'text.snapshot', text: 'approved', final: true }, { audience: 'answer' });
          return;
        }
        t.emit({ t: 'text.snapshot', text: 'done', final: true }, { audience: 'answer' });
      },
    });
    const c1 = await w1.client();

    // 1. Channel account isolation (Item 4):
    //    - Unmatched message on `isolated-chan` with a secret-looking token -> nobody, redacted, NEVER in owner inbox!
    await isolatedChan.inject({
      id: 'msg-unmatched-1',
      conversation: { id: 'room-stranger', kind: 'dm' },
      sender: { channelUserId: 'stranger-99', evidence: 'platform_signed' },
      text: 'hello Bearer supersecret_token_value_1234567890',
    });
    //    - Explicitly dropped message (`on: 'drop'`) -> nobody, NEVER in owner inbox!
    await isolatedChan.inject({
      id: 'msg-dropped-1',
      conversation: { id: 'room-stranger', kind: 'dm' },
      sender: { channelUserId: 'stranger-99', evidence: 'platform_signed' },
      text: 'buy spam now',
    });
    //    - Unmatched webhook (`source.kind === 'webhook'`) -> kind: 'webhook', nobody, NEVER in owner inbox!
    await webhookChan.inject({
      id: 'wh-unmatched-1',
      account: 'default',
      conversation: { id: 'ci-hook', kind: 'other' },
      sender: { channelUserId: 'ci-system', evidence: 'none' },
      source: { kind: 'webhook', webhook: 'ci-build' },
      text: 'build #42 finished',
    });

    // Verify owner inbox has ZERO notices from unmatched channel/webhook messages!
    expect((await c1.noticesRead({ all: true })).notices).toHaveLength(0);

    // 2. Matched channel_message (owner DM)
    await w1.chat.inject({
      id: 'msg-owner-1',
      account: 'default',
      conversation: { id: 'dm-alice', kind: 'dm' },
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      text: 'hello agent',
    });
    const ownerSessKey = await asyncUntil(async () => {
      const s = (await c1.sessions()).find((x) => x.sessionKey.includes('dm-alice'));
      return s?.sessionKey;
    });

    // 3. Tell & Ask between sessions
    await c1.input('chat:s2', 'boot s2');
    await c1.listenAdd({ target: 'chat:s2', via: 'wait', kinds: ['tell', 'ask', 'session'] });
    await c1.tell({ target: 'chat:s2', from: ownerSessKey, line: 'FYI tell item' });
    await c1.ask({ target: 'chat:s2', from: ownerSessKey, line: 'Please answer ask item', waiter: { person: 'me' } });

    // 4. Request (approval) + timed reminder (`request` + `reminder` kinds!)
    await c1.input('chat:req-sess', 'ASK_APPROVAL');
    await asyncUntil(async () => (await c1.requestsList()).requests.some((r) => r.requestId === 'req-items-1'));
    await asyncUntil(async () => (await c1.itemsList({ kind: 'reminder' })).items.some((r) => r.requestId === 'req-items-1'));

    // 5. Fired follow-up timer (`timer` kind)
    const timer = await c1.listenTimerAdd({
      target: 'chat:s2',
      delayMs: 50,
      note: 'Check progress timer',
    });
    await asyncUntil(async () => {
      const r = await c1.itemsList({ kind: 'timer' });
      return r.items.some((i) => i.from.timerId === timer.id) ? r.items : undefined;
    });

    // 6. Notice delivered to nobody (a subagent whose parent is tracked nowhere)
    appendObservedTurnFailure(w1, 'observe:term-audit', 't-audit-1', {
      parent: 'nonexistent-parent-audit',
      sessionKind: 'subagent',
      nativeId: 'local/term-audit',
    });

    // Verify ALL kinds appear in items.list with exact fields & redaction
    const allRes = await c1.itemsList({ limit: 100 });
    const kindsPresent = new Set(allRes.items.map((i) => i.kind));
    expect(kindsPresent.has('channel_message')).toBe(true);
    expect(kindsPresent.has('webhook')).toBe(true);
    expect(kindsPresent.has('tell')).toBe(true);
    expect(kindsPresent.has('ask')).toBe(true);
    expect(kindsPresent.has('timer')).toBe(true);
    expect(kindsPresent.has('request')).toBe(true);
    expect(kindsPresent.has('reminder')).toBe(true);
    expect(kindsPresent.has('notice')).toBe(true);

    // Check channel isolation & secret redaction on unmatched channel message
    const unmatchedItem = allRes.items.find((i) => i.kind === 'channel_message' && i.from.channel === 'isolated-chan' && i.summary?.includes('hello'));
    expect(unmatchedItem).toBeDefined();
    expect(unmatchedItem!.wentToNobody).toBe(true);
    expect(unmatchedItem!.summary).not.toContain('supersecret_token_value_1234567890');
    expect(unmatchedItem!.summary).toContain('[redacted]');
    expect(unmatchedItem!.destinations).toEqual([expect.objectContaining({ kind: 'nobody', reason: 'no_match' })]);

    const droppedItem = allRes.items.find((i) => i.kind === 'channel_message' && i.summary?.includes('buy spam'));
    expect(droppedItem).toBeDefined();
    expect(droppedItem!.wentToNobody).toBe(true);
    expect(droppedItem!.rules).toContain('drop-spam');
    expect(droppedItem!.destinations).toEqual([expect.objectContaining({ kind: 'nobody', reason: 'drop_rule' })]);

    const webhookItem = allRes.items.find((i) => i.kind === 'webhook');
    expect(webhookItem).toBeDefined();
    expect(webhookItem!.wentToNobody).toBe(true);
    expect(webhookItem!.from.webhook).toBe('ci-build');

    // Filters: --nobody, --kind, --addressee, --session
    const nobodyOnly = await c1.itemsList({ nobody: true });
    expect(nobodyOnly.items.length).toBeGreaterThanOrEqual(4);
    expect(nobodyOnly.items.every((i) => i.wentToNobody)).toBe(true);

    const agentFiltered = await c1.itemsList({ addressee: 'agent:chat:s2' });
    expect(agentFiltered.items.some((i) => i.kind === 'tell')).toBe(true);
    expect(agentFiltered.items.some((i) => i.kind === 'ask')).toBe(true);
    expect(agentFiltered.items.some((i) => i.kind === 'timer')).toBe(true);

    // Live KernelContext.items.onChange + KernelContext.items.list (ID-10)
    expect(modCtx?.items).toBeDefined();
    expect(liveItems.length).toBeGreaterThan(0);
    const ownerOrigin: Origin = {
      kind: 'human',
      principal: { id: 'fake:alice', labels: ['owner'] },
      evidence: 'platform_signed',
      via: 'fake:default:dm',
      by: { user: 'alice' },
    };
    const modList = await modCtx!.items!.list(ownerOrigin, { nobody: true });
    expect(modList.ok).toBe(true);
    if (modList.ok) expect(modList.value.items.length).toBeGreaterThanOrEqual(4);

    // External module with non-owner origin MUST throw (ID-10)
    const strangerOrigin: Origin = {
      kind: 'human',
      principal: { id: 'fake:bob', labels: [] },
      evidence: 'platform_signed',
      via: 'fake:default:dm',
    };
    await expect(modCtx!.items!.list(strangerOrigin)).rejects.toThrow(/refused origin|owner/);

    // Strict wire ACLs:
    // - Backend key (readwrite & read) -> forbidden (PB-1 / PB-7)
    const rwBackend = await w1.backend('ext', { access: 'readwrite' });
    expect(await rwBackend.c.exchange({ type: 'items.list' })).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    const roBackend = await w1.backend('ext', { access: 'read' });
    expect(await roBackend.c.exchange({ type: 'items.list' })).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    // - Session token caller -> its own session's items only; another session's -> forbidden (RF-23)
    const sessClient = await connectSessionClient(w1, 'chat:s2', 'chat');
    const own = (await sessClient.exchange({ type: 'items.list', limit: 100 })) as { ok: boolean; value?: { items: IoItemRecord[] } };
    expect(own.ok).toBe(true);
    expect(own.value!.items.length).toBeGreaterThan(0);
    expect(
      own.value!.items.every(
        (i) => i.sessionKey === 'chat:s2' || i.from.sessionKey === 'chat:s2' || i.destinations.some((d) => d.kind === 'agent' && d.sessionKey === 'chat:s2'),
      ),
    ).toBe(true);
    expect(await sessClient.exchange({ type: 'items.list', sessionKey: 'observe:term-audit' })).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    // - Non-owner direct call -> forbidden
    expect(w1.gw.itemsList({}, strangerOrigin)).toMatchObject({ ok: false, code: 'forbidden', detail: { reason: 'not_owner' } });

    // CLI: `aio items --nobody --json` & human-readable output
    const cliJson = await cli(['items', '--socket', w1.config.socketPath, '--nobody', '--limit', '10', '--json']);
    expect(cliJson.code).toBe(0);
    const parsedCli = JSON.parse(cliJson.out) as { items: IoItemRecord[]; hasMore: boolean };
    expect(parsedCli.items.length).toBeGreaterThanOrEqual(4);
    expect(parsedCli.items.every((i) => i.wentToNobody)).toBe(true);

    const cliHuman = await cli(['items', '--socket', w1.config.socketPath, '--kind', 'webhook,notice', '--limit', '5']);
    expect(cliHuman.code).toBe(0);
    expect(cliHuman.out).toContain('webhook');

    // Restart persistence: stop daemon and start a fresh daemon on the SAME `dir`
    c1.close();
    await w1.stop();

    const { itemsProbe: _ip, ...rawRestart } = raw;
    const w2 = await daemon({ dir, raw: rawRestart });
    const c2 = await w2.client();
    const afterRestart = await c2.itemsList({ limit: 100 });
    expect(afterRestart.items.some((i) => i.kind === 'notice' && i.sessionKey === 'observe:term-audit' && i.wentToNobody)).toBe(true);
    expect(afterRestart.items.some((i) => i.kind === 'webhook' && i.wentToNobody)).toBe(true);
    expect(afterRestart.items.some((i) => i.kind === 'tell')).toBe(true);
    expect(afterRestart.items.some((i) => i.kind === 'request' && i.requestId === 'req-items-1')).toBe(true);
    expect(afterRestart.items.some((i) => i.kind === 'timer' && i.from.timerId === timer.id)).toBe(true);
  });
});

describe('a failed turn nobody upstream can be told of (IR-8)', () => {
  it("reaches the owner when someone other than the owner started the session: its code only, never its answer #IR-8", async () => {
    const w = await daemon({ raw: { agents: { chat: { harness: 'claude-code' } }, defaultAgent: 'chat' } });
    const c = await w.client();
    // A module-isolated session (a hub's, a shared chat's) has no owner starter.
    (w.gw as unknown as { setSessionIsolatedPosture(key: string, isolated: boolean): void }).setSessionIsolatedPosture('observe:hub-term', true);
    const turnId = 't-hub-1';
    w.gw.hub.append('observe:hub-term', { ts: Date.now(), level: 'headline', audience: 'status', durability: 'durable', visibility: 'participants', body: { t: 'session.bound', nativeId: 'local/hub-term', observe: { input: 'none', answers: 'none', interrupt: 'keys', fidelity: 'transcript', where: 'terminal' } } });
    w.gw.hub.append('observe:hub-term', { ts: Date.now() + 1, turnId, level: 'headline', audience: 'status', durability: 'durable', visibility: 'participants', body: { t: 'turn.started', turnId, inputIds: [`in:${turnId}`] } });
    w.gw.hub.append('observe:hub-term', { ts: Date.now() + 2, turnId, level: 'headline', audience: 'answer', durability: 'durable', visibility: 'participants', body: { t: 'text.snapshot', text: 'PRIVATE-ANSWER of a guest', final: true } });
    w.gw.hub.append('observe:hub-term', { ts: Date.now() + 3, turnId, level: 'headline', audience: 'status', durability: 'durable', visibility: 'participants', body: { t: 'turn.completed', turnId, status: 'failed', error: { code: 'start_failed', message: 'profile "restricted" changes tool permissions' } } });
    expect(w.gw.resolveSessionUpstream('observe:hub-term')).toEqual({ kind: 'none', reason: 'non_owner_starter' });
    const mine = await asyncUntil(async () => {
      const r = await c.noticesRead({ all: true });
      const got = r.notices.filter((n) => n.child === 'observe:hub-term');
      return got.length ? got : undefined;
    });
    expect(mine.map((n) => (n.block.event === 'notice' ? n.block.code : n.block.event))).toEqual(['turn.failed']);
    const said = JSON.stringify(mine);
    expect(said).toContain('Turn failed (start_failed).');
    expect(said).toContain('was started by someone other than the owner');
    expect(said).not.toContain('PRIVATE-ANSWER');
    const items = await c.itemsList({ sessionKey: 'observe:hub-term', kind: 'notice' });
    expect(items.items.some((i) => i.wentToNobody)).toBe(false);
  });
});
