import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { SessionInfo, SessionRoleAnswer, errors, type KernelContext, type ModuleManifest, type Origin, type SessionEvent } from '@agents-io/protocol';
import { SqliteSessionLog } from '@agents-io/session';
import type { FakeTurnScript } from '@agents-io/testkit';
import { FEATURES, LocalClient, ModuleRegistry, SessionIndex } from '@agents-io/kernel';
import { builtinModules } from '../src/bundle.js';
import { exitCodeFor } from '../src/cli.js';
import { cli } from './cli-helpers.js';
import { cleanups, daemon, until, type World } from './helpers.js';

/*
 * Session roles (feature `session.role`, INVARIANTS SI-11; docs/HOSTS.md §4.32a) and each session's
 * direct upstream in the listing (feature `session.upstream`): the owner gives any session a free
 * label, kept in its log as `session.role` and folded into the session index; who leads whom is
 * not set anywhere, it is the upstream chain notices already resolve.
 */

const DISPLAY: Origin = { kind: 'peer', principal: { id: 'external:display', labels: ['external'] }, evidence: 'shared_secret', via: 'display', adapter: 'display' };
const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });

const script: FakeTurnScript = async (t) => {
  const said = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
  t.emit({ t: 'text.snapshot', text: `echo: ${said}`, final: true }, { audience: 'answer' });
};

const raw = () => ({
  harnesses: { cc: { use: 'claude-code' } },
  agents: { coder: { harness: 'cc', sessionParams: { cwdRoots: ['work'], envKeys: [] } } },
  defaultAgent: 'coder',
  topicTitles: { enabled: false },
});

async function world(o: { dir?: string } = {}) {
  let k!: KernelContext;
  const probe: ModuleManifest<undefined> = { id: 'probe', kind: 'feature', setup: (ctx) => ((k = ctx), {}) };
  const w = await daemon({
    ...(o.dir ? { dir: o.dir } : {}),
    raw: raw(),
    script,
    moduleRegistry: new ModuleRegistry([...builtinModules.modules, probe]),
  });
  return { w, k: () => k };
}

const turns = (w: World, key: string) => w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'turn.completed').length;
const settled = (w: World, key: string, n = 1) => until(() => w.gw.sessions().find((s) => s.sessionKey === key)?.state === 'idle' && turns(w, key) >= n);
const roleEvents = (w: World, key: string) =>
  w.gw.hub.log
    .read(key, 0)
    .filter((e): e is SessionEvent & { body: { t: 'session.role' } } => e.body.t === 'session.role')
    .map((e) => e.body);
const listed = (w: World, key: string) => w.gw.sessions().find((s) => s.sessionKey === key);

describe('session.role', () => {
  it('sets, shares, clears once per change, moves no time, shows in sessions and agents.list, and advertises the features #SI-11', async () => {
    const { w } = await world();
    const c = await w.client();
    expect(await c.features()).toEqual(expect.arrayContaining(['session.role', 'session.upstream']));
    expect(FEATURES).toEqual(expect.arrayContaining(['session.role', 'session.upstream']));

    await c.input('s-lead', 'lead the work');
    await c.input('s-other', 'other work');
    await settled(w, 's-lead');
    await settled(w, 's-other');
    const lastAt = listed(w, 's-lead')?.lastAt;
    // Its card is kept for a pull here, so no turn runs (RF-24: else the card wakes it, and the turn moves its time).
    for (const k of ['s-lead', 's-other']) await c.listenHold({ target: k, hold: true });

    const r = await c.setSessionRole('s-lead', '  coordinator ');
    expect(errors(SessionRoleAnswer, r)).toEqual([]);
    expect(r).toEqual({ sessionKey: 's-lead', role: 'coordinator' });
    // The same role again writes nothing; several sessions may share one.
    expect(await c.setSessionRole('s-lead', 'coordinator')).toEqual(r);
    expect(await c.setSessionRole('s-other', 'coordinator')).toEqual({ sessionKey: 's-other', role: 'coordinator' });
    expect(roleEvents(w, 's-lead')).toEqual([{ t: 'session.role', role: 'coordinator', by: 'me' }]);

    const info = listed(w, 's-lead')!;
    expect(errors(SessionInfo, info)).toEqual([]);
    expect(info.role).toBe('coordinator');
    expect(info.lastAt).toBe(lastAt);
    expect((await c.agentsList()).agents.find((a) => a.session === 's-lead')?.role).toBe('coordinator');

    // Clear: one event, the field leaves every listing; clearing again writes nothing.
    expect(await c.setSessionRole('s-lead', null)).toEqual({ sessionKey: 's-lead' });
    expect(await c.setSessionRole('s-lead', null)).toEqual({ sessionKey: 's-lead' });
    expect(roleEvents(w, 's-lead')).toEqual([
      { t: 'session.role', role: 'coordinator', by: 'me' },
      { t: 'session.role', role: null, by: 'me' },
    ]);
    expect(listed(w, 's-lead')?.role).toBeUndefined();
    expect((await c.agentsList()).agents.find((a) => a.session === 's-lead')?.role).toBeUndefined();
  });

  it('cleans the label and refuses an empty or long one, a run, an unknown session, and anyone but the owner or a host #SI-11', async () => {
    const { w, k } = await world();
    const c = await w.client();
    await c.input('mine', 'hello');
    await settled(w, 'mine');

    expect(await c.setSessionRole('mine', ' ‮home\t\n  lab\u0007 ')).toEqual({ sessionKey: 'mine', role: 'home lab' });
    expect(await c.exchange({ type: 'session.role.set', sessionKey: 'mine', role: ' \n\u0000 ' })).toMatchObject({ ok: false, error: { code: 'invalid_frame', detail: { reason: 'empty', max: 40 } } });
    expect(await c.exchange({ type: 'session.role.set', sessionKey: 'mine', role: 'r'.repeat(41) })).toMatchObject({ ok: false, error: { code: 'invalid_frame', detail: { reason: 'too_long', max: 40 } } });
    expect(await c.exchange({ type: 'session.role.set', sessionKey: 'run:r1', role: 'x' })).toMatchObject({ ok: false, error: { code: 'unsupported' } });
    expect(await c.exchange({ type: 'session.role.set', sessionKey: 'nobody', role: 'x' })).toMatchObject({ ok: false, error: { code: 'not_found' } });

    // A display's plugin, even for a session it holds, may not: a role is the owner's word.
    expect(await k().sessions.create({ opId: 'd-role-1', sessionKey: 'display:x', input: text('display turn') }, DISPLAY)).toMatchObject({ ok: true });
    await settled(w, 'display:x');
    expect(await k().sessions.setRole!('display:x', 'mine now', DISPLAY)).toMatchObject({ ok: false, code: 'forbidden', detail: { reason: 'not_owner' } });
    expect(w.gw.setSessionRole('mine', 'x', DISPLAY)).toMatchObject({ ok: false, code: 'forbidden' });

    // A host may.
    const h = await w.host({ name: 'board' });
    expect(await h.exchange({ type: 'session.role.set', sessionKey: 'display:x', role: 'reviewer' })).toMatchObject({ ok: true, value: { sessionKey: 'display:x', role: 'reviewer' } });
    expect(roleEvents(w, 'display:x')).toEqual([{ t: 'session.role', role: 'reviewer', by: 'host:board' }]);

    // A session's own agent, over its token: refused, saying who may.
    const token = w.gw.sessionTokens.mint({ hostId: 'h_aaaaaaaaaaaaaaaa', sessionKey: 'mine', agent: 'coder', machineId: null, bid: null }).token;
    const s = await LocalClient.connect(w.config.socketPath, { token });
    cleanups.push(() => s.close());
    await expect(s.call('session.role.set', { role: 'coordinator' })).rejects.toMatchObject({ code: 'forbidden', message: expect.stringMatching(/owner/) });
    expect(listed(w, 'mine')?.role).toBe('home lab');
  });

  it('opId replays the kept answer, and the role survives an index rebuild and a trimmed log #SI-11 #PL-6', async () => {
    const { w } = await world();
    const c = await w.client();
    await c.input('s-keep', 'first');
    await c.input('s-clear', 'second');
    await settled(w, 's-keep');
    await settled(w, 's-clear');
    const first = await c.exchange({ type: 'session.role.set', sessionKey: 's-keep', role: 'homelab', opId: 'op-role-1' });
    expect(first).toMatchObject({ ok: true, value: { sessionKey: 's-keep', role: 'homelab' } });
    expect(await c.exchange({ type: 'session.role.set', sessionKey: 's-keep', role: 'homelab', opId: 'op-role-1' })).toMatchObject({ ok: true, replayed: true, value: { role: 'homelab' } });
    await c.setSessionRole('s-clear', 'temporary');
    await c.setSessionRole('s-clear', null);
    await w.stop();

    const db = new DatabaseSync(w.config.logPath);
    db.exec('DROP TABLE session_index');
    db.close();
    const again = await world({ dir: w.dir });
    expect(listed(again.w, 's-keep')?.role).toBe('homelab');
    expect(listed(again.w, 's-clear')?.role).toBeUndefined();
    await again.w.stop();

    const log2 = new SqliteSessionLog({ path: w.config.logPath });
    log2.db.prepare("DELETE FROM events WHERE json_extract(json, '$.body.t') = 'session.role'").run();
    const idx = new SessionIndex(log2.db, {
      heads: () => log2.heads(),
      read: (key, from) => log2.read(key, from),
      tables: () => ({}),
      tableSessions: () => [],
      boundHarness: () => undefined,
    });
    idx.rebuild('s-keep');
    idx.rebuild('s-clear');
    expect(idx.get('s-keep')?.role).toBe('homelab');
    expect(idx.get('s-clear')?.role).toBeUndefined();
    log2.close();
  });

  it('aio role set, list and clear; usage and refusals as exit codes #SI-11', async () => {
    const { w } = await world();
    const c = await w.client();
    await c.input('s1', 'hello');
    await c.input('s2', 'world');
    await settled(w, 's1');
    await settled(w, 's2');
    const sock = ['--socket', w.config.socketPath];

    const set = await cli(['role', 'set', ...sock, 's1', 'code', 'reviewer']);
    expect(set.code, set.err).toBe(0);
    expect(set.out).toBe('s1: code reviewer\n');
    expect((await cli(['role', 'set', ...sock, 's2', 'coordinator', '--json'])).out).toBe(`${JSON.stringify({ sessionKey: 's2', role: 'coordinator' }, null, 2)}\n`);

    const list = await cli(['role', 'list', ...sock, '--json']);
    expect(list.code, list.err).toBe(0);
    const roles = (JSON.parse(list.out) as { roles: { session: string; role: string; state: string }[] }).roles;
    expect(roles.map((r) => [r.role, r.session])).toEqual([
      ['code reviewer', 's1'],
      ['coordinator', 's2'],
    ]);
    expect((await cli(['role', 'list', ...sock])).out).toMatch(/^code reviewer\ts1\t/);
    expect((await cli(['agents', ...sock])).out).toContain('role="coordinator"');

    const cleared = await cli(['role', 'clear', ...sock, 's2', '--json']);
    expect(cleared.code, cleared.err).toBe(0);
    expect(JSON.parse(cleared.out)).toEqual({ sessionKey: 's2' });

    expect((await cli(['role', 'set', ...sock, 'nope', 'x'])).code).toBe(65);
    expect((await cli(['role', 'set', ...sock, 's1', 'x'.repeat(41)])).code).toBe(65);
    await expect(cli(['role', 'set', ...sock, 's1'])).rejects.toSatisfy((e: unknown) => exitCodeFor(e) === 2);
    await expect(cli(['role', 'clear', ...sock, 's1', 'extra'])).rejects.toSatisfy((e: unknown) => exitCodeFor(e) === 2);
    await expect(cli(['role', 'rename', ...sock])).rejects.toSatisfy((e: unknown) => exitCodeFor(e) === 2);
  });
});

describe('session.upstream', () => {
  it('lists each session with its direct upstream (a dispatcher agent, else the owner who started it) without reading a whole log #SI-11 #PL-6', async () => {
    const { w, k } = await world();
    const c = await w.client();
    await c.input('s-parent', 'lead');
    await c.input('s-child', 'work');
    await settled(w, 's-parent');
    await settled(w, 's-child');
    w.gw.dispatches.record({ kind: 'session', by: { sessionKey: 's-parent' }, target: { sessionKey: 's-child' }, waiter: { session: 's-parent' } });

    const read = vi.spyOn(w.gw.hub.log, 'read');
    const all = w.gw.sessions();
    const viaCtx = k().sessions.list();
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();

    const child = all.find((s) => s.sessionKey === 's-child')!;
    expect(errors(SessionInfo, child)).toEqual([]);
    expect(child.upstream).toEqual({ kind: 'agent', sessionKey: 's-parent', basis: 'dispatch' });
    expect(all.find((s) => s.sessionKey === 's-parent')?.upstream).toEqual({ kind: 'owner', basis: 'starter' });
    expect(viaCtx.find((s) => s.sessionKey === 's-child')?.upstream).toEqual(child.upstream);
    // The same resolution notices use, without its principal id.
    expect(w.gw.resolveSessionUpstream('s-child', { ignoreCallerWaiting: true })).toEqual({ kind: 'agent', sessionKey: 's-parent', basis: 'dispatch' });
  });
});
