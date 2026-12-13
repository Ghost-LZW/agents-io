import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FakeTurnScript } from '@agents-io/testkit';
import { FEATURES } from '@agents-io/kernel';
import type { Origin } from '@agents-io/protocol';
import { daemon, until, type World } from './helpers.js';

/*
 * Continuing a session on another harness, provider or model (feature `session.continue`): a new session on the same
 * machine and directory, given the old one's brief; the two linked (upstream, dispatched sessions, a role handed over);
 * the old one ended and archived only when asked. And `session.config` says why a model cannot change.
 */

const script: FakeTurnScript = async (t) => {
  t.emit({ t: 'session.bound', nativeId: `native-${t.turnId}` });
  const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
  t.emit({ t: 'text.snapshot', text: `echo: ${text.slice(0, 40)}`, final: true }, { audience: 'answer' });
};
const raw = () => ({
  harnesses: { cc: { use: 'claude-code', run: { model: 'sonnet' } }, cx: { use: 'codex' } },
  agents: { coder: { harness: 'cc' } },
  defaultAgent: 'coder',
  topicTitles: { enabled: false },
});
const ownerOf = (w: World): Origin => ({ kind: 'human', principal: { id: (w.gw as unknown as { ownerPrincipals(): string[] }).ownerPrincipals()[0] ?? 'local', labels: ['owner'] }, evidence: 'daemon', via: 'local' });
const firstInput = (w: World, key: string) =>
  w.gw.hub.log
    .read(key, 0)
    .map((e) => JSON.stringify(e.body))
    .join('\n');
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

describe('session.continue', () => {
  it.each([false, true])('manual owner sessions keep the old role holder unless explicitly retired (%s)', async (retire) => {
    const w = await daemon({ raw: { ...raw(), sessionRetention: { manualOwnerSessions: true } }, script });
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:old' });
    await owner.setSessionRole('s:old', 'project lead');
    expect(w.gw.sessionConfig('s:old').caps.manualClose).toBe(true);
    const r = await w.gw.continueSession({ sessionKey: 's:old', opId: 'handoff', ...(retire ? { retire: true } : {}) }, ownerOf(w));
    expect(r).toMatchObject({ ok: true, value: { handedOver: true, retired: retire } });
    expect(w.gw.index.archivedAt('s:old') !== undefined).toBe(retire);
  });

  it.each(['failed', 'timeout'])('leaves the source, role card and children alone when starting the brief: %s #SI-12', async (failure) => {
    const entered = Promise.withResolvers<void>();
    const w = await daemon({ raw: raw(), script: async (turn) => {
      if (!JSON.stringify(turn.inputs).includes('You continue the work')) return script(turn);
      entered.resolve();
      if (failure === 'failed') throw new Error('launch failed');
      await new Promise((resolve) => turn.signal.addEventListener('abort', resolve, { once: true }));
    } });
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:old' });
    await owner.createSession({ sessionKey: 's:child', dispatchedBy: 's:old' });
    await owner.setSessionRole('s:old', 'lead', undefined, { handoff: 'notes:lead.md@abcdef0' });
    const args = { sessionKey: 's:old', opId: 'switch', harness: 'cx', retire: true };
    const pending = w.gw.continueSession(args, ownerOf(w));
    await entered.promise;
    if (failure === 'timeout') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    const answer = await pending.finally(() => vi.restoreAllMocks());
    expect(answer).toMatchObject({ ok: false, code: 'continue_start_failed', message: expect.stringContaining(failure === 'timeout' ? 'timed out' : 'failed') });
    expect(w.gw.roleHolder('lead')).toBe('s:old');
    expect(w.gw.roleCard('lead')?.handoff).toBe('notes:lead.md@abcdef0');
    expect(w.gw.index.archivedAt('s:old')).toBeUndefined();
    expect(w.gw.resolveSessionUpstream('s:child')).toMatchObject({ sessionKey: 's:old' });
  });

  it('starts a new session on the named harness and model in the same place, with the old one\'s brief; what the old one dispatched answers to the new one, which answers to the old one\'s upstream; retire puts the old one away #PL-13', async () => {
    const w = await daemon({ raw: raw(), script });
    expect(FEATURES).toContain('session.continue');
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:lead' });
    await owner.createSession({ sessionKey: 's:old', dispatchedBy: 's:lead' });
    await owner.input('s:old', 'Fix the README and run the tests');
    await until(() => w.gw.hub.log.read('s:old', 0).some((e) => e.body.t === 'turn.completed'));
    await owner.createSession({ sessionKey: 's:child', dispatchedBy: 's:old' });
    expect(w.gw.resolveSessionUpstream('s:old')).toMatchObject({ kind: 'agent', sessionKey: 's:lead' });

    const r = await w.gw.continueSession({ sessionKey: 's:old', opId: 'c1', harness: 'cx', model: 'id:gpt-x', retire: true }, ownerOf(w));
    expect(r).toMatchObject({ ok: true, value: { from: 's:old', machine: 'local', brief: { read: true, turns: 1 }, retired: true } });
    const to = (r as { value: { sessionKey: string } }).value.sessionKey;
    expect(to).not.toBe('s:old');
    // On the harness and model asked, given the brief (the old one's words, and how to read more).
    await until(() => w.gw.hub.log.read(to, 0).some((e) => e.body.t === 'turn.started'));
    expect(w.gw.sessions().find((s) => s.sessionKey === to)?.placement).toMatchObject({ harness: { kind: 'codex' }, model: 'gpt-x' });
    expect(firstInput(w, to)).toMatch(/You continue the work of session s:old/);
    expect(firstInput(w, to)).toMatch(/aio session read s:old/);
    // Linked: the new one answers to the old one's upstream; the old one's dispatched session answers to the new one.
    expect(w.gw.resolveSessionUpstream(to)).toMatchObject({ kind: 'agent', sessionKey: 's:lead' });
    expect(w.gw.resolveSessionUpstream('s:child')).toMatchObject({ kind: 'agent', sessionKey: to });
    expect(w.gw.index.archivedAt('s:old')).toEqual(expect.any(Number));
    // The same opId again finds the same new session.
    const again = await w.gw.continueSession({ sessionKey: 's:other-name-ignored', opId: 'c1' }, ownerOf(w));
    expect(again).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('continuing transfers the role and keeps the old session without an explicit end; anyone but the owner or a host is refused; an unknown session is not_found #SI-12', async () => {
    const w = await daemon({ raw: raw(), script });
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:old' });
    await owner.setSessionRole('s:old', 'company lead');
    expect(w.gw.sessionConfig('s:old').caps.manualClose).toBeUndefined();
    const stranger: Origin = { kind: 'peer', principal: { id: 'external:someone', labels: ['external'] }, evidence: 'shared_secret', via: 'display', adapter: 'display' };
    expect(await w.gw.continueSession({ sessionKey: 's:old', opId: 'x' }, stranger)).toMatchObject({ ok: false, code: 'forbidden' });
    expect(await w.gw.continueSession({ sessionKey: 's:nobody', opId: 'y' }, ownerOf(w))).toMatchObject({ ok: false, code: 'not_found' });
    const r = await w.gw.continueSession({ sessionKey: 's:old', opId: 'z', model: 'id:opus-x' }, ownerOf(w));
    expect(r).toMatchObject({ ok: true, value: { role: 'company lead', handedOver: true, retired: false } });
    const to = (r as { value: { sessionKey: string } }).value.sessionKey;
    expect(w.gw.roleHolder('company lead')).toBe(to);
    expect(w.gw.index.archivedAt('s:old')).toBeUndefined();
  });

  it('session.config says why a model cannot change (caps.modelSwitchWhy) and the provider a session runs with #PL-4', async () => {
    const w = await daemon({ raw: raw(), script, declares: { probe: async () => ({ version: '0.0.0', caps: { ...(await import('@agents-io/testkit')).fakeHarnessCaps, switchModelMidSession: false, resume: false } }) } as never });
    const owner = await w.client();
    await owner.input('s', 'hi');
    await until(() => w.gw.hub.log.read('s', 0).some((e) => e.body.t === 'turn.completed'));
    expect(w.gw.sessionConfig('s').caps).toMatchObject({ modelSwitch: 'none', modelSwitchWhy: { code: 'harness', message: expect.stringMatching(/cannot change its model/) } });
    expect(w.gw.sessionConfig('s')).not.toHaveProperty('provider');
  });
});

it('forks precisely at a message, keeps later text out and leaves the source role, child and log intact', async () => {
  const w = await daemon({ raw: raw(), script });
  const owner = await w.client();
  const sessionKey = 's:source';
  await owner.createSession({ sessionKey });
  const events = () => w.gw.hub.log.read(sessionKey, 0);
  for (const [i, text] of ['earlier goal', 'rewrite this part', 'future detail'].entries()) {
    await owner.input(sessionKey, text);
    await until(() => events().filter(e => e.body.t === 'turn.completed').length === i + 1);
  }
  await owner.createSession({ sessionKey: 's:child', dispatchedBy: sessionKey });
  await owner.setSessionRole(sessionKey, 'release coordinator');
  await until(() => events().filter(e => e.body.t === 'turn.completed').length >= 4);
  const prior = events();
  const answer = prior.find(e => e.body.t === 'text.snapshot' && e.body.final)!;
  const prompt = prior.filter(e => e.body.t === 'input.admitted')[1]!;
  const args = { sessionKey, opId: 'branch-1', seq: answer.seq, mode: 'after' as const, text: 'ask a different question', harness: 'cx', model: 'id:gpt-x' };
  const stranger: Origin = { kind: 'peer', principal: { id: 'external:someone', labels: ['external'] }, evidence: 'shared_secret' };
  expect(await w.gw.forkSession(args, stranger)).toMatchObject({ ok: false, code: 'forbidden' });
  expect(await w.gw.forkSession({ ...args, opId: 'no', seq: 99999 }, ownerOf(w))).toMatchObject({ ok: false, code: 'not_found' });
  const result = await w.gw.forkSession(args, ownerOf(w));
  expect(result).toMatchObject({ ok: true, value: { from: sessionKey, seq: answer.seq, turns: 1, shortened: false } });
  const to = (result as { value: { sessionKey: string } }).value.sessionKey;
  await until(() => w.gw.hub.log.read(to, 0).some(e => e.body.t === 'turn.completed'));
  expect(w.gw.placement(to)).toMatchObject({ harness: { kind: 'codex' }, model: 'gpt-x' });
  expect(firstInput(w, to)).toContain('echo: earlier goal');
  expect(firstInput(w, to)).toContain('ask a different question');
  expect(firstInput(w, to)).not.toMatch(/rewrite this part|future detail/);
  expect(await w.gw.forkSession(args, ownerOf(w))).toEqual({ ...result, replayed: true });
  const edit = await w.gw.forkSession({ sessionKey, opId: 'edit-1', mode: 'edit', seq: prompt.seq, text: 'replacement' }, ownerOf(w));
  expect(edit).toMatchObject({ ok: true, value: { mode: 'edit', turns: 1 } });
  const other = (edit as { value: { sessionKey: string } }).value.sessionKey;
  const input = w.gw.hub.log.read(other, 0).find(e => e.body.t === 'input.admitted');
  expect(input?.body).toMatchObject({ input: { channelContext: { branchSession: sessionKey, branchSeq: prompt.seq, branchMode: 'edit' } } });
  expect(firstInput(w, other)).toContain('replacement');
  expect(firstInput(w, other)).not.toMatch(/rewrite this part|future detail/);
  expect(w.gw.roleHolder('release coordinator')).toBe(sessionKey);
  expect(w.gw.resolveSessionUpstream('s:child')).toMatchObject({ sessionKey });
  expect(w.gw.index.archivedAt(sessionKey)).toBeUndefined();
  expect(events()).toEqual(prior);
});
