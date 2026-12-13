import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { SessionArchiveAnswer, SessionInfo, SessionsPastAnswer, errors, type KernelContext, type ModuleManifest, type Origin, type SessionEvent } from '@agents-io/protocol';
import type { FakeTurnScript } from '@agents-io/testkit';
import { FEATURES, ModuleRegistry } from '@agents-io/kernel';
import type { OpReceipt } from '../../kernel/src/client-ops.js';
import { builtinModules } from '../src/bundle.js';
import { exitCodeFor } from '../src/cli.js';
import { cli } from './cli-helpers.js';
import { daemon, until, type World } from './helpers.js';

/*
 * Archiving sessions (feature `session.archive`, INVARIANTS PL-11; docs/HOSTS.md §4.25): a session
 * put away leaves the `sessions` listing (everywhere at once) and comes back when asked or when an
 * input it admits finds it so; never a deletion; each change one `session.archived` in its log, the
 * index keeps it and a rebuild from the log gives it again; who may (owner, host, the principal
 * that holds the session); `KernelContext.sessions.archive`, `sessions.past`, the CLI and the chat.
 */

const OWNER: Origin = { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'device_only', via: 'test', adapter: 'test' };
const DISPLAY: Origin = { kind: 'human', principal: { id: 'external:display', labels: ['external'] }, evidence: 'device_only', via: 'display', adapter: 'display' };
const alice = { channelUserId: 'alice', evidence: 'platform_signed' as const };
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

/** The daemon and a plugin's kernel context. */
async function world(o: { dir?: string; backends?: boolean } = {}) {
  let k!: KernelContext;
  const probe: ModuleManifest<undefined> = { id: 'probe', kind: 'feature', setup: (ctx) => ((k = ctx), {}) };
  const w = await daemon({ ...(o.dir ? { dir: o.dir } : {}), raw: { ...raw(), ...(o.backends ? { backends: { web: {} } } : {}) }, script, moduleRegistry: new ModuleRegistry([...builtinModules.modules, probe]) });
  return { w, k: () => k };
}

const turns = (w: World, key: string) => w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'turn.completed').length;
const settled = (w: World, key: string, n = 1) => until(() => w.gw.sessions().find((s) => s.sessionKey === key)?.state === 'idle' && turns(w, key) >= n);
const archivedEvents = (w: World, key: string) => w.gw.hub.log.read(key, 0).filter((e): e is SessionEvent & { body: { t: 'session.archived' } } => e.body.t === 'session.archived').map((e) => e.body);
const keys = (list: SessionInfo[]) => list.map((s) => s.sessionKey);

describe('session.archive', () => {
  it('puts a session away and back: out of the sessions listing by default (only / include ask for it), archivedAt, one session.archived per change (twice is one), back without any input; opId answers the kept answer; client.features lists it #PL-11', async () => {
    const { w } = await world();
    const c = await w.client();
    expect(await c.features()).toContain('session.archive');
    expect(FEATURES).toContain('session.archive');
    await c.input('s1', 'hello');
    await c.input('s2', 'hello');
    await settled(w, 's1');
    await settled(w, 's2');
    const head = w.gw.hub.log.head('s1');
    const prior = w.gw.hub.log.read('s1', 0);
    const a = await c.archive('s1');
    expect(errors(SessionArchiveAnswer, a)).toEqual([]);
    expect(a).toEqual({ sessionKey: 's1', archived: true, archivedAt: expect.any(Number) });
    // Twice: the same answer, one event.
    expect(await c.archive('s1')).toEqual(a);
    expect(archivedEvents(w, 's1')).toEqual([{ t: 'session.archived', archived: true, by: 'me' }]);
    expect(keys(await c.sessions())).toEqual(['s2']);
    expect(keys(await c.sessions({ archived: 'exclude' }))).toEqual(['s2']);
    expect(keys(await c.sessions({ archived: 'only' }))).toEqual(['s1']);
    const all = await c.sessions({ archived: 'include' });
    expect(keys(all)).toEqual(['s1', 's2']);
    expect(all[0]!.archivedAt).toBe(a.archivedAt);
    expect(all[1]!.archivedAt).toBeUndefined();
    for (const s of all) expect(errors(SessionInfo, s)).toEqual([]);
    // Never a deletion: the log is all there.
    expect(w.gw.hub.log.read('s1', 0).slice(0, prior.length)).toEqual(prior);
    expect(w.gw.hub.log.read('s1', head).map((e) => e.body)).toMatchObject([
      { t: 'notice', code: 'runtime_restart' }, // release the existing binding exactly once
      { t: 'session.archived', archived: true },
    ]);
    // Back: no input is sent, no turn runs.
    expect(await c.archive('s1', false)).toEqual({ sessionKey: 's1', archived: false });
    expect(await c.archive('s1', false)).toEqual({ sessionKey: 's1', archived: false });
    expect(archivedEvents(w, 's1')).toEqual([{ t: 'session.archived', archived: true, by: 'me' }, { t: 'session.archived', archived: false, by: 'me' }]);
    expect(w.gw.hub.log.read('s1', head).map((e) => e.body.t)).toEqual(['notice', 'session.archived', 'session.archived']);
    expect(keys(await c.sessions())).toEqual(['s1', 's2']);
    // An opId: the retry gets the kept answer and acts on nothing, not even the tab close (feature
    // `session.close`): by then a message may have put it back and started it in a new tab.
    const writes = vi.spyOn(w.gw, 'archiveSession');
    const first = await c.exchange({ type: 'session.archive', sessionKey: 's2', opId: 'op-1' });
    expect(first).toMatchObject({ ok: true, opId: 'op-1', seq: expect.any(Number), value: { sessionKey: 's2', archived: true } });
    expect(writes).toHaveBeenCalledTimes(1);
    await c.archive('s2', false);
    const before = writes.mock.calls.length;
    expect(await c.exchange({ type: 'session.archive', sessionKey: 's2', opId: 'op-1' })).toMatchObject({ ok: true, replayed: true, value: { archived: true } });
    expect(writes).toHaveBeenCalledTimes(before);
    writes.mockRestore();
    expect((await c.sessions({ archived: 'only' })).length).toBe(0);
  });

  it('end and archive stops only the requested headless turn and releases the binding until new input', async () => {
    let stopped = 0;
    const w = await daemon({
      raw: { ...raw(), sessionRetention: { manualOwnerSessions: true } },
      script: async (t) => {
        if (stopped) return script(t);
        await new Promise<void>((resolve) => t.signal.addEventListener('abort', () => { stopped++; resolve(); }, { once: true }));
      },
    });
    const c = await w.client();
    const key = 'headless';
    await c.input(key, 'start');
    await until(() => w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.started'));
    const req = { type: 'session.archive' as const, sessionKey: key, archived: true, close: true };
    expect(await c.exchange(req)).toMatchObject({ ok: false, error: { code: 'session_busy' } });
    expect(w.gw.index.archivedAt(key)).toBeUndefined();
    expect(stopped).toBe(0);
    expect(await c.exchange({ ...req, force: true, opId: 'end-headless' })).toMatchObject({ ok: true, value: { archived: true } });
    expect(stopped).toBe(1);
    expect(w.gw.placement(key).running).toBe(false);
    const events = w.gw.hub.log.read(key, 0).map((e) => e.body.t);
    expect(events).toContain('turn.completed');
    expect(events.indexOf('turn.completed')).toBeLessThan(events.indexOf('session.archived'));
    expect(await c.archive(key, false)).toMatchObject({ archived: false });
    expect(w.gw.placement(key).running).toBe(false);
    expect(turns(w, key)).toBe(1);
    await c.input(key, 'resume');
    await settled(w, key, 2);
    expect(stopped).toBe(1);
    await w.stop();
  });

  it('end and archive preserves media on restore for a direct owner conversation', async () => {
    const w = await daemon({ raw: { ...raw(), sessionRetention: { manualOwnerSessions: true } }, script, gateway: { blobRetention: { putAwayDelayMs: 0, sweepEveryMs: 0 } } });
    const c = await w.client();
    const image = await w.gw.blobs.put(Buffer.from('photo fixture'), { mime: 'image/jpeg' });
    await c.command({ type: 'input', sessionKey: 'pic', input: { content: [{ type: 'text', text: 'hi' }, { type: 'image', ref: image, mime: 'image/jpeg' }] }, mode: 'queue' });
    await settled(w, 'pic');
    expect(await c.archive('pic')).toMatchObject({ archived: true });
    await new Promise((r) => setTimeout(r, 100));
    expect(await w.gw.blobs.stat(image)).toBeDefined();
    expect(await c.archive('pic', false)).toMatchObject({ archived: false });
    expect(await w.gw.blobs.stat(image)).toBeDefined();
    await w.stop();
  });

  it('an input the session admits puts it back by itself, and its log says so (session.archived with the input) #PL-11', async () => {
    const { w } = await world();
    const c = await w.client();
    await c.input('s1', 'hello');
    await settled(w, 's1');
    await c.archive('s1');
    await c.input('s1', 'again');
    await until(() => archivedEvents(w, 's1').length === 2);
    const back = archivedEvents(w, 's1')[1]!;
    expect(back).toEqual({ t: 'session.archived', archived: false, by: 'me', inputId: expect.any(String) });
    const admitted = w.gw.hub.log.read('s1', 0).filter((e) => e.body.t === 'input.admitted').at(-1)!;
    expect(back.inputId).toBe((admitted.body as { inputId: string }).inputId);
    expect(keys(await c.sessions())).toEqual(['s1']);
    await settled(w, 's1', 2);
  });

  it('what does not put it back: an input kept only as context (observe_only), a command, an input rolled back with its batch (no session.archived written, still archived) #PL-11', async () => {
    const { w } = await world();
    const c = await w.client();
    await c.input('s1', 'hello');
    await settled(w, 's1');
    const a = await c.archive('s1');
    const tick = () => new Promise((r) => setTimeout(r, 30));
    // Kept only as context (a group message not addressed to the bot is this).
    expect(await c.exchange({ type: 'command', command: { type: 'input', sessionKey: 's1', mode: 'observe', input: { content: [{ type: 'text', text: 'fyi' }] } } })).toMatchObject({ ok: true, value: { disposition: 'observe_only' } });
    // A command is no input.
    await c.exchange({ type: 'command', command: { type: 'interrupt', sessionKey: 's1' } });
    // Admitted, then rolled back with its op receipt: never admitted.
    const records = w.gw.records;
    const put = records.putOp.bind(records);
    let failing = true;
    records.putOp = (r: OpReceipt) => {
      if (failing) {
        failing = false;
        throw new Error('disk I/O error');
      }
      put(r);
    };
    const lost = await c.exchange({ type: 'command', opId: 'op-r', command: { type: 'input', sessionKey: 's1', mode: 'queue', input: { content: [{ type: 'text', text: 'lost' }] } } });
    expect(lost).toMatchObject({ ok: false, error: { code: 'internal' } });
    await tick();
    expect(archivedEvents(w, 's1')).toEqual([{ t: 'session.archived', archived: true, by: 'me' }]);
    expect((await c.sessions({ archived: 'only' }))[0]).toMatchObject({ sessionKey: 's1', archivedAt: a.archivedAt });
    expect(turns(w, 's1')).toBe(1);
  });

  it('sessions.past marks an archived hosted session (archived: true) and lists it by default; archived: exclude / only filter it; archiving or putting back keeps its lastAt and place #PL-11', async () => {
    const { w } = await world();
    const c = await w.client();
    await c.input('s1', 'hello');
    await c.input('s2', 'hello');
    await settled(w, 's1');
    await settled(w, 's2');
    const order = (r: SessionsPastAnswer) => r.sessions.map((s) => [s.hosted?.sessionKey, s.lastAt]);
    const before = order(await c.sessionsPast());
    const lastEventAt = () => w.gw.adminSessions().sessions.find((s) => s.sessionKey === 's1')?.lastEventAt;
    const adminBefore = lastEventAt();
    await c.archive('s1');
    const past = await c.sessionsPast();
    // Archiving is not activity: the same times, the same order (the console's last event time too).
    expect(order(past)).toEqual(before);
    expect(lastEventAt()).toBe(adminBefore);
    expect(errors(SessionsPastAnswer, past)).toEqual([]);
    expect(past.sessions.find((s) => s.hosted?.sessionKey === 's1')).toMatchObject({ archived: true });
    expect(past.sessions.find((s) => s.hosted?.sessionKey === 's2')).not.toHaveProperty('archived');
    expect((await c.sessionsPast({ archived: 'exclude' })).sessions.map((s) => s.hosted?.sessionKey)).toEqual(['s2']);
    expect(await c.sessionsPast({ archived: 'only' })).toEqual({ sessions: [expect.objectContaining({ hosted: expect.objectContaining({ sessionKey: 's1' }), archived: true })] });
    await c.archive('s1', false);
    expect(order(await c.sessionsPast())).toEqual(before);
  });

  it('a rebuild from the log keeps it: with no index at start it is archived again, since the same time; KernelContext.sessions.list gives archivedAt #PL-11 #PL-6', async () => {
    const { w } = await world();
    const c = await w.client();
    await c.input('s1', 'hello');
    await settled(w, 's1');
    const a = await c.archive('s1');
    await w.stop();
    const db = new DatabaseSync(w.config.logPath);
    db.exec('DROP TABLE session_index');
    db.close();
    const again = await world({ dir: w.dir });
    const c2 = await again.w.client();
    expect(await c2.sessions()).toEqual([]);
    expect((await c2.sessions({ archived: 'only' }))[0]).toMatchObject({ sessionKey: 's1', archivedAt: a.archivedAt });
    expect(again.k().sessions.list().find((s) => s.sessionKey === 's1')).toMatchObject({ archivedAt: a.archivedAt });
  });

  it('who may: the owner and a host connection any session; a display\'s plugin as its own principal only the session it holds, not the owner\'s, and not once the owner talked in it; refusals: not_found, run: unsupported, a backend key forbidden #PL-11', async () => {
    const { w, k } = await world({ backends: true });
    const c = await w.client();
    await c.input('mine', 'the owner\'s');
    await settled(w, 'mine');
    expect(await k().sessions.create({ opId: 'd-1', sessionKey: 'display:x', input: text('the display\'s') }, DISPLAY)).toMatchObject({ ok: true });
    await settled(w, 'display:x');
    // The plugin: its own session yes, the owner's no.
    expect(await k().sessions.archive('display:x', true, DISPLAY)).toEqual({ ok: true, value: { sessionKey: 'display:x', archived: true, archivedAt: expect.any(Number) } });
    expect(archivedEvents(w, 'display:x')).toEqual([{ t: 'session.archived', archived: true, by: 'external:display' }]);
    expect(await k().sessions.archive('display:x', false, DISPLAY)).toMatchObject({ ok: true, value: { archived: false } });
    expect(await k().sessions.archive('mine', true, DISPLAY)).toMatchObject({ ok: false, code: 'forbidden' });
    expect(await k().sessions.archive('mine', true, { ...DISPLAY, principal: null })).toMatchObject({ ok: false, code: 'forbidden' });
    expect(archivedEvents(w, 'mine')).toEqual([]);
    // Once the owner talks there, the plugin holds it no more.
    await c.input('display:x', 'now mine');
    await settled(w, 'display:x', 2);
    expect(await k().sessions.archive('display:x', true, DISPLAY)).toMatchObject({ ok: false, code: 'forbidden' });
    // The owner, as a plugin calls it for them, and a host connection: any session.
    expect(await k().sessions.archive('display:x', true, OWNER)).toMatchObject({ ok: true, value: { archived: true } });
    const h = await w.host({ name: 'board' });
    expect(await h.exchange({ type: 'session.archive', sessionKey: 'mine' })).toMatchObject({ ok: true, value: { sessionKey: 'mine', archived: true } });
    expect(archivedEvents(w, 'mine')).toEqual([{ t: 'session.archived', archived: true, by: 'host:board' }]);
    // Refusals.
    expect(await c.exchange({ type: 'session.archive', sessionKey: 'nobody' })).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(await c.exchange({ type: 'session.archive', sessionKey: 'run:r1' })).toMatchObject({ ok: false, error: { code: 'unsupported' } });
    expect(await k().sessions.archive('nobody', true, OWNER)).toMatchObject({ ok: false, code: 'not_found' });
    const { c: b } = await w.backend('web');
    expect(await b.exchange({ type: 'session.archive', sessionKey: 'mine', archived: false })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(keys(await c.sessions({ archived: 'only' }))).toEqual(['display:x', 'mine']);
  });

  it('aio archive / aio unarchive, aio sessions --archived / --all; a key that is not a session exits 65, the others still done #PL-11', async () => {
    const { w } = await world();
    const c = await w.client();
    await c.input('s1', 'hello');
    await c.input('s2', 'hello');
    await settled(w, 's1');
    await settled(w, 's2');
    const sock = ['--socket', w.config.socketPath];
    const put = await cli(['archive', ...sock, 's1']);
    expect(put.code, put.err).toBe(0);
    expect(put.out).toBe('archived s1 (aio unarchive s1 puts it back; a message to it does too)\n');
    const listed = await cli(['sessions', ...sock]);
    expect(listed.out.trimEnd().split('\n').map((l) => l.split('\t')[0])).toEqual(['s2']);
    const only = await cli(['sessions', ...sock, '--archived']);
    expect(only.out).toMatch(/^s1\tidle\t.*\tarchived\n$/);
    const all = await cli(['sessions', ...sock, '--all']);
    expect(all.out.trimEnd().split('\n').map((l) => l.split('\t')[0])).toEqual(['s1', 's2']);
    await expect(cli(['sessions', ...sock, '--all', '--archived'])).rejects.toThrow('--archived or --all, not both');
    const past = await cli(['sessions', ...sock, '--past', '--archived']);
    expect(past.out).toMatch(/idle \(hosted s1, archived\)\n$/);
    const back = await cli(['unarchive', ...sock, 's1']);
    expect(back.out).toBe('unarchived s1\n');
    const bad = await cli(['archive', ...sock, 'nope', 's2']);
    expect(bad.code).toBe(65);
    expect(bad.err).toMatch(/^not_found: no session nope/);
    expect(bad.out).toBe('archived s2 (aio unarchive s2 puts it back; a message to it does too)\n');
    expect(keys(await c.sessions({ archived: 'only' }))).toEqual(['s2']);
    await expect(cli(['archive', ...sock])).rejects.toSatisfy((e: unknown) => exitCodeFor(e) === 2);
  });

  it('chat /archive puts the chat\'s current topic session away and says how it comes back; the topic stays, the next message brings it back #PL-11', async () => {
    const { w } = await world();
    const replies = () => w.chat.sent.map((s) => s.edits.at(-1)?.text ?? s.msg.text ?? '');
    await w.chat.inject({ sender: alice, text: '/archive' });
    await until(() => replies().some((t) => t === 'Nothing to archive here yet: this topic has no session.'));
    await w.chat.inject({ sender: alice, text: 'hello' });
    const key = await until(() => w.gw.sessions().find((s) => s.sessionKey.startsWith('fake:'))?.sessionKey);
    await settled(w, key);
    await w.chat.inject({ sender: alice, text: '/archive' });
    const said = await until(() => replies().find((t) => t.startsWith('Archived ')));
    expect(said).toBe(`Archived ${key}: it is out of the session lists now; nothing is deleted and the topic stays. Your next message here brings it back (or aio unarchive ${key}).`);
    const c = await w.client();
    expect(keys(await c.sessions())).not.toContain(key);
    expect(archivedEvents(w, key)).toEqual([{ t: 'session.archived', archived: true, by: 'fake:alice' }]);
    await w.chat.inject({ sender: alice, text: 'back again' });
    await until(() => archivedEvents(w, key).length === 2);
    expect(keys(await c.sessions())).toContain(key);
  });
});
