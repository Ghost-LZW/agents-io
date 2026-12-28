import { describe, expect, it } from 'vitest';
import { errors, HostStatusAnswer, hostStatusLines, type Origin, type SessionInfo } from '@agents-io/protocol';
import type { FakeTurnScript } from '@agents-io/testkit';
import { retentionVerdict, type RetentionFacts } from '@agents-io/kernel';
import { resolveConfig } from '../src/index.js';
import { cli } from './cli-helpers.js';
import { daemon, until, type World } from './helpers.js';

/*
 * What the host archives by itself (INVARIANTS SR-1, packages/kernel/src/session-retention.ts): a session dead at its
 * start (harness gone, no turn completed) after a short grace, its upstream told once; a session ended (harness gone,
 * nothing waiting on it) after a window, with a quiet record; never one that rule 3 keeps. One config section, shown in
 * `aio status`; each archive says why in its log, in `aio items` and through `aio explain`.
 */

const OWNER: Origin = { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'device_only', via: 'test', adapter: 'test' };
const MIN = 60_000;
const DAY = 86_400_000;

/** Fails a turn whose input says "fail" (the fake then reports the turn again: a late report changes nothing); answers any other. */
const script: FakeTurnScript = async (t) => {
  const said = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
  if (said.includes('fail')) t.emit({ t: 'turn.completed', turnId: t.turnId, status: 'failed', error: { code: 'api_error', retryable: false } });
  else t.emit({ t: 'text.snapshot', text: `echo: ${said}`, final: true }, { audience: 'answer' });
};

const raw = (extra: Record<string, unknown> = {}) => ({
  harnesses: { cc: { use: 'claude-code' } },
  agents: { coder: { harness: 'cc', sessionParams: { cwdRoots: ['work'], envKeys: [] } } },
  defaultAgent: 'coder',
  topicTitles: { enabled: false },
  ...extra,
});

/** A daemon whose retention sweeps only when asked, on a clock the test moves. */
async function world(extra: Record<string, unknown> = {}) {
  const clock = { at: Date.now() };
  const w = await daemon({ raw: raw(extra), script, gateway: { sessionRetention: { sweepEveryMs: 0, now: () => clock.at }, blobRetention: { putAwayDelayMs: 0, sweepEveryMs: 0 } } });
  return { w, clock };
}

const info = (w: World, key: string): SessionInfo | undefined => w.gw.sessions('include').find((s) => s.sessionKey === key);
const archivedEvent = (w: World, key: string) => w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'session.archived').at(-1);
const turnDone = (w: World, key: string) => until(() => info(w, key)?.state === 'idle' && w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.completed'));

/** Its harness gone: the lane that held it closed (what an exited terminal agent is to its machine's list). */
async function harnessGone(w: World, key: string): Promise<void> {
  const gw = w.gw as unknown as { lanes: Map<string, unknown>; closeLane(key: string, lane: unknown, reason: string): Promise<void> };
  await gw.closeLane(key, gw.lanes.get(key), 'test');
  expect(info(w, key)?.placement?.running).toBe(false);
}

async function session(w: World, key: string, text: string): Promise<void> {
  const c = await w.client();
  await c.input(key, text);
  await turnDone(w, key);
  await harnessGone(w, key);
}

describe('the rules (retentionVerdict) #SR-1', () => {
  const limits = { deadAfterMs: 10 * MIN, endedAfterMs: 3 * DAY };
  const now = 1_000 * DAY;
  const dead: RetentionFacts = { running: false, quietSince: now - 11 * MIN, turns: { started: 1, completedOk: 0 } };

  it('dead at start: harness gone, its only turns failed, quiet past the grace; not before, not with a completed turn, not put back by hand #SR-1', () => {
    expect(retentionVerdict(dead, limits, now)).toMatchObject({ archive: true, rule: 'dead_at_start' });
    expect(retentionVerdict({ ...dead, turns: { started: 3, completedOk: 0 } }, limits, now)).toMatchObject({ archive: true, rule: 'dead_at_start', why: expect.stringContaining('all 3 turns failed') });
    expect(retentionVerdict({ ...dead, quietSince: now - 9 * MIN }, limits, now)).toEqual({ archive: false, keep: 'quiet_too_short' });
    expect(retentionVerdict({ ...dead, turns: { started: 2, completedOk: 1 } }, limits, now)).toMatchObject({ archive: false });
    expect(retentionVerdict({ ...dead, turns: { started: 0, completedOk: 0 } }, limits, now)).toMatchObject({ archive: false });
    expect(retentionVerdict({ ...dead, putBackByHand: true }, limits, now)).toMatchObject({ archive: false });
    expect(retentionVerdict(dead, { ...limits, deadAfterMs: 0 }, now)).toMatchObject({ archive: false });
  });

  it('ended: harness gone and quiet past the window, whatever its turns; 0 turns it off #SR-1', () => {
    const ended: RetentionFacts = { running: false, quietSince: now - 3 * DAY - MIN, turns: { started: 5, completedOk: 4 } };
    expect(retentionVerdict(ended, limits, now)).toMatchObject({ archive: true, rule: 'ended' });
    expect(retentionVerdict({ ...ended, putBackByHand: true }, limits, now)).toMatchObject({ archive: true, rule: 'ended' });
    expect(retentionVerdict({ ...ended, quietSince: now - 2 * DAY }, limits, now)).toMatchObject({ archive: false });
    expect(retentionVerdict(ended, { ...limits, endedAfterMs: 0 }, now)).toMatchObject({ archive: false });
  });

  it('never while its harness runs or cannot be told, nor when rule 3 keeps it #SR-1', () => {
    const old: RetentionFacts = { running: false, quietSince: now - 30 * DAY, turns: { started: 1, completedOk: 0 } };
    expect(retentionVerdict({ ...old, running: true }, limits, now)).toEqual({ archive: false, keep: 'running' });
    expect(retentionVerdict({ ...old, running: undefined }, limits, now)).toEqual({ archive: false, keep: 'running_unknown' });
    for (const keep of ['role', 'configured', 'owner_feed', 'channel', 'keep_listed', 'retiring', 'open_request', 'queued', 'waiter'] as const) {
      expect(retentionVerdict({ ...old, keep }, limits, now)).toEqual({ archive: false, keep });
    }
  });
});

describe('the host archives by itself #SR-1', () => {
  it('manual owner sessions survive both clocks, while dispatched work still ages out', async () => {
    const { w, clock } = await world({ sessionRetention: { manualOwnerSessions: true } });
    await session(w, 'owner-failed', 'please fail');
    await session(w, 'owner-ended', 'ok');
    await session(w, 'worker', 'ok');
    w.gw.dispatches.record({ kind: 'session', by: { sessionKey: 'owner-ended' }, target: { sessionKey: 'worker' }, waiter: { session: 'owner-ended' } });
    expect(w.gw.sessionConfig('owner-ended').caps.manualClose).toBe(true);
    expect(w.gw.sessionConfig('worker').caps.manualClose).toBeUndefined();
    clock.at = Date.now() + 4 * DAY;
    expect(await w.gw.sessionRetention.sweep()).toEqual({ deadAtStart: 0, ended: 1 });
    expect(info(w, 'owner-failed')?.archivedAt).toBeUndefined();
    expect(info(w, 'owner-ended')?.archivedAt).toBeUndefined();
    expect(info(w, 'worker')?.archivedAt).toEqual(expect.any(Number));
    const status = w.gw.hostStatusValue();
    expect(status.sessionRetention).toMatchObject({ manualOwnerSessions: true, enabled: true });
    expect(hostStatusLines(status).join('\n')).toContain('manual');
    await w.stop();
  });

  it('manualOwnerSessions still lets exited disposable muster worker sessions age out while protecting role holders and normal owner chats #SR-1', async () => {
    const { w, clock } = await world({ sessionRetention: { manualOwnerSessions: true } });
    await session(w, 'owner-chat', 'hello');
    await session(w, 'worker-by-prompt', 'Read the file /home/u/.muster/runs/abc123-def456/task.md and finish');
    await session(w, 'worker-by-dir', 'do work');
    w.gw.hub.append('worker-by-dir', {
      ts: clock.at,
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      body: { t: 'session.placed', machine: 'local', cwd: '/home/u/.muster/wt/task-1' },
    });
    await session(w, 's:muster:ephemeral-1', 'do work');
    await session(w, 'worker-with-role', 'Read the file /home/u/.muster/runs/role-1/task.md');
    w.gw.hub.append('worker-with-role', {
      ts: clock.at,
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      body: { t: 'session.role', role: 'lead', by: 'owner' },
    });

    expect(w.gw.sessionConfig('owner-chat').caps.manualClose).toBe(true);
    expect(w.gw.sessionConfig('worker-by-prompt').caps.manualClose).toBeUndefined();
    expect(w.gw.sessionConfig('worker-by-dir').caps.manualClose).toBeUndefined();
    expect(w.gw.sessionConfig('s:muster:ephemeral-1').caps.manualClose).toBeUndefined();
    expect(w.gw.sessionConfig('worker-with-role').caps.manualClose).toBe(true);

    clock.at = Date.now() + 4 * DAY;
    expect(await w.gw.sessionRetention.sweep()).toEqual({ deadAtStart: 0, ended: 3 });
    expect(info(w, 'owner-chat')?.archivedAt).toBeUndefined();
    expect(info(w, 'worker-with-role')?.archivedAt).toBeUndefined();
    expect(info(w, 'worker-by-prompt')?.archivedAt).toEqual(expect.any(Number));
    expect(info(w, 'worker-by-dir')?.archivedAt).toEqual(expect.any(Number));
    expect(info(w, 's:muster:ephemeral-1')?.archivedAt).toEqual(expect.any(Number));
    await w.stop();
  });

  it('dead at start: archived after the grace with why, its upstream told once, in items and explain; a second sweep does nothing #SR-1', async () => {
    const { w, clock } = await world();
    await session(w, 'dead', 'please fail');
    expect(info(w, 'dead')?.attention?.state).toBe('failed');

    clock.at = Date.now() + 9 * MIN;
    expect(await w.gw.sessionRetention.sweep()).toEqual({ deadAtStart: 0, ended: 0 });
    expect(info(w, 'dead')?.archivedAt).toBeUndefined();

    clock.at = Date.now() + 11 * MIN;
    expect(await w.gw.sessionRetention.sweep()).toEqual({ deadAtStart: 1, ended: 0 });
    expect(info(w, 'dead')?.archivedAt).toBeDefined();
    const ev = archivedEvent(w, 'dead')!;
    expect(ev.body).toMatchObject({ t: 'session.archived', archived: true, by: 'host:retention', reason: 'dead_at_start', why: expect.stringContaining('its one turn failed') });

    // Told once: one notice to its upstream (the owner who started it: the owner's inbox), recorded as an item.
    const c = await w.client();
    const items = (await c.itemsList({ sessionKey: 'dead' })).items.filter((i) => i.code === 'session.archived');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: `out:retention:dead:${ev.seq}`, kind: 'notice', upstream: { kind: 'owner' } });
    expect(items[0]!.summary).toContain('dead at start');
    expect(w.gw.waits.readFor('fake:alice', { all: true }).notices.filter((n) => n.block.code === 'session.archived')).toHaveLength(1);

    // aio explain answers it by its item id.
    expect(await (await w.host()).explain(items[0]!.id)).toMatchObject({ kind: 'archive', sessionKey: 'dead', seq: ev.seq, reason: 'dead_at_start', by: 'host:retention', archivedNow: true });

    clock.at += 10 * MIN;
    expect(await w.gw.sessionRetention.sweep()).toEqual({ deadAtStart: 0, ended: 0 });
    expect((await c.itemsList({ sessionKey: 'dead' })).items.filter((i) => i.code === 'session.archived')).toHaveLength(1);
    await w.stop();
  });

  it('an archive the host makes deletes nothing: the media of its inputs stay, unlike an archive someone asks for (MD-2) #SR-1 #MD-2', async () => {
    const { w, clock } = await world();
    const photo = await w.gw.blobs.put(Buffer.from('a photo sent to a session that died'), { mime: 'image/jpeg' });
    const c = await w.client();
    await c.command({ type: 'input', sessionKey: 'pic', input: { content: [{ type: 'text', text: 'please fail' }, { type: 'image', ref: photo, mime: 'image/jpeg' }] }, mode: 'queue' });
    await turnDone(w, 'pic');
    await harnessGone(w, 'pic');
    clock.at = Date.now() + 11 * MIN;
    expect(await w.gw.sessionRetention.sweep()).toEqual({ deadAtStart: 1, ended: 0 });
    await new Promise((r) => setTimeout(r, 100));
    expect(await w.gw.blobs.stat(photo)).toBeDefined();
    // The same session archived by the owner (put back first) takes its media with it.
    expect(w.gw.archiveSession('pic', false, OWNER)).toMatchObject({ ok: true });
    expect(w.gw.archiveSession('pic', true, OWNER)).toMatchObject({ ok: true });
    await until(async () => (await w.gw.blobs.stat(photo)) === undefined);
    await w.stop();
  });

  it('dead at start tells an agent upstream (the session that dispatched it) through the default notice-upstream rule #SR-1', async () => {
    const { w, clock } = await world();
    await session(w, 'lead', 'hello');
    const h = await w.host();
    const child = await h.createSession({ agent: 'coder', dispatchedBy: 'lead', input: { content: [{ type: 'text', text: 'please fail' }] } });
    await turnDone(w, child.sessionKey);
    await harnessGone(w, child.sessionKey);
    clock.at = Date.now() + 11 * MIN;
    expect(await w.gw.sessionRetention.sweep()).toEqual({ deadAtStart: 1, ended: 0 });
    const c = await w.client();
    const item = (await c.itemsList({ sessionKey: child.sessionKey })).items.find((i) => i.code === 'session.archived')!;
    expect(item).toMatchObject({ upstream: { kind: 'agent', sessionKey: 'lead' }, rules: ['default:notice-upstream'] });
    expect(item.destinations).toEqual([expect.objectContaining({ kind: 'agent', sessionKey: 'lead' })]);
    // The lead itself completed a turn and is not past the ended window: it stays.
    expect(info(w, 'lead')?.archivedAt).toBeUndefined();
    await w.stop();
  });

  it('ended: a session that completed a turn is not dead at start; past the window it is archived with a quiet record that went to nobody #SR-1', async () => {
    const { w, clock } = await world();
    await session(w, 'done', 'hello');
    clock.at = Date.now() + 2 * DAY;
    expect(await w.gw.sessionRetention.sweep()).toEqual({ deadAtStart: 0, ended: 0 });
    clock.at = Date.now() + 3 * DAY + MIN;
    expect(await w.gw.sessionRetention.sweep()).toEqual({ deadAtStart: 0, ended: 1 });
    const ev = archivedEvent(w, 'done')!;
    expect(ev.body).toMatchObject({ archived: true, by: 'host:retention', reason: 'ended' });
    const c = await w.client();
    const item = (await c.itemsList({ sessionKey: 'done' })).items.find((i) => i.code === 'session.archived')!;
    expect(item).toMatchObject({ id: `out:retention:done:${ev.seq}`, kind: 'notice', rules: [] });
    expect(item.destinations).toEqual([{ kind: 'nobody', reason: 'retention_quiet' }]);
    expect(w.gw.waits.readFor('fake:alice', { all: true }).notices.filter((n) => n.block.code === 'session.archived')).toHaveLength(0);
    expect(await (await w.host()).explain(`retention:done:${ev.seq}`)).toMatchObject({ kind: 'archive', reason: 'ended', itemId: item.id });
    await w.stop();
  });

  it('never: a role, a running harness, an open request, queued input, a waiter, the owner\'s, the local default and a backend\'s session, a channel\'s, keep #SR-1', async () => {
    const { w, clock } = await world({ policy: { owners: ['fake:alice'], ownerSessionKey: 'mine' }, local: { principal: 'me', session: 'deflt' }, backends: { bk: {} }, sessionRetention: { keep: ['kept'] } });
    const c = await w.client();
    for (const k of ['roled', 'requested', 'queued', 'watched', 'mine', 'deflt', 'bk', 'kept', 'free']) await session(w, k, 'please fail');
    await c.input('running', 'please fail');
    await turnDone(w, 'running');
    expect(info(w, 'running')?.placement?.running).toBe(true);
    await c.setSessionRole('roled', 'lead');
    w.gw.hub.append('requested', { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'request.opened', requestId: 'r1', kind: 'question', title: 'which?', resolver: { kind: 'human' }, payload: { question: 'which?' } } as never });
    expect(w.gw.hub.snapshot('requested').pendingRequests).toHaveLength(1);
    w.gw.hub.append('queued', { ts: Date.now(), level: 'detail', audience: 'status', durability: 'durable', body: { t: 'input.admitted', inputId: 'in-q', disposition: 'queued' } as never });
    expect(w.gw.hub.snapshot('queued').queued).toEqual(['in-q']);
    await c.waitAdd({ child: { sessionKey: 'watched' }, until: 'end', waiter: { person: 'local:me', route: 'none' } });
    // A channel conversation's session.
    const { inputId } = await w.chat.inject({ id: 'm1', sender: { channelUserId: 'alice', evidence: 'platform_signed' }, conversation: { id: 'dm1', kind: 'dm' }, content: [{ type: 'text', text: 'please fail' }] });
    const chatKey = await until(() => w.gw.sessions().find((s) => w.gw.hub.log.read(s.sessionKey, 0).some((e) => e.body.t === 'input.admitted' && e.body.inputId === inputId))?.sessionKey);
    await turnDone(w, chatKey);
    await harnessGone(w, chatKey);

    clock.at = Date.now() + 30 * DAY;
    expect(await w.gw.sessionRetention.sweep()).toEqual({ deadAtStart: 1, ended: 0 });
    const away = w.gw.sessions('only').map((s) => s.sessionKey);
    expect(away).toEqual(['free']);
    await w.stop();
  });

  it('a session the owner put back is left alone for the window again; then ended, never dead at start #SR-1', async () => {
    const { w, clock } = await world();
    await session(w, 'back', 'please fail');
    clock.at = Date.now() + 11 * MIN;
    expect(await w.gw.sessionRetention.sweep()).toEqual({ deadAtStart: 1, ended: 0 });
    expect(w.gw.archiveSession('back', false, OWNER)).toMatchObject({ ok: true, value: { archived: false } });
    const putBack = Date.now();
    clock.at = putBack + 2 * DAY;
    expect(await w.gw.sessionRetention.sweep()).toEqual({ deadAtStart: 0, ended: 0 });
    expect(info(w, 'back')?.archivedAt).toBeUndefined();
    clock.at = putBack + 3 * DAY + MIN;
    expect(await w.gw.sessionRetention.sweep()).toEqual({ deadAtStart: 0, ended: 1 });
    expect(archivedEvent(w, 'back')!.body).toMatchObject({ archived: true, reason: 'ended' });
    await w.stop();
  });
});

describe('the config section and aio status #SR-1', () => {
  it('sessionRetention resolves to the two windows (defaults 10 minutes and 3 days), each 0 off, enabled: false both #SR-1', () => {
    const base = { dataDir: '/tmp/x', policy: { owners: ['fake:alice'] }, harnesses: { cc: { use: 'claude-code' } } };
    const ctx = { env: {}, baseDir: '/tmp/x', cwd: '/tmp/x' };
    expect(resolveConfig(base, ctx).sessionRetention).toEqual({ deadAfterMs: 10 * MIN, endedAfterMs: 3 * DAY, keep: [] });
    expect(resolveConfig({ ...base, sessionRetention: { deadAfterMinutes: 0, endedAfterDays: 7, keep: ['a', 'a'] } }, ctx).sessionRetention).toEqual({ deadAfterMs: 0, endedAfterMs: 7 * DAY, keep: ['a'] });
    expect(resolveConfig({ ...base, sessionRetention: { enabled: false } }, ctx).sessionRetention).toEqual({ deadAfterMs: 0, endedAfterMs: 0, keep: [] });
    expect(() => resolveConfig({ ...base, sessionRetention: { endedAfterDays: -1 } }, ctx)).toThrow();
  });

  it('aio status shows the section and what the sweeps archived; off archives nothing #SR-1', async () => {
    const { w, clock } = await world({ sessionRetention: { deadAfterMinutes: 5, endedAfterDays: 0 } });
    await session(w, 'dead', 'please fail');
    clock.at = Date.now() + 6 * MIN;
    await w.gw.sessionRetention.sweep();
    const c = await w.client();
    const s = await c.hostStatus();
    expect(errors(HostStatusAnswer, s)).toEqual([]);
    expect(s.sessionRetention).toMatchObject({ enabled: true, deadAfterMs: 5 * MIN, keep: [], sweepEveryMs: 0, lastSweepAt: clock.at, archived: { deadAtStart: 1, ended: 0 } });
    expect(s.sessionRetention).not.toHaveProperty('endedAfterMs');
    const text = hostStatusLines(s, clock.at).join('\n');
    expect(text).toContain('session retention: on');
    expect(text).toContain('dead at start: archived 5m after its last event');
    expect(text).toContain('ended: off');
    expect(text).toContain('archived since start: 1 dead at start, 0 ended');
    // aio status on the host, and an agent of the owner's over reach (its pass), say the same.
    const printed = await cli(['status', '--socket', w.config.socketPath]);
    expect(printed.code, printed.err).toBe(0);
    expect(printed.out).toContain('dead at start: archived 5m after its last event');
    expect(JSON.parse((await cli(['status', '--socket', w.config.socketPath, '--json'])).out)).toEqual(s);
    await session(w, 'agent', 'hello');
    const pass = w.gw.sessionTokens.mint({ hostId: 'h_aaaaaaaaaaaaaaaa', sessionKey: 'agent', agent: 'coder', machineId: null, bid: null }).token;
    const viaReach = await w.gw.handleSessionRpc(pass, 'status', {}, { machineId: null });
    expect(viaReach).toMatchObject({ ok: true, value: { sessionRetention: { deadAfterMs: 5 * MIN } } });
    await w.stop();

    const off = await world({ sessionRetention: { enabled: false } });
    await session(off.w, 'dead', 'please fail');
    off.clock.at = Date.now() + 30 * DAY;
    expect(await off.w.gw.sessionRetention.sweep()).toEqual({ deadAtStart: 0, ended: 0 });
    expect(info(off.w, 'dead')?.archivedAt).toBeUndefined();
    expect(hostStatusLines(await (await off.w.client()).hostStatus()).join('\n')).toContain('session retention: off');
    await off.w.stop();
  });
});
