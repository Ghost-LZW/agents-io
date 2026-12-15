import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SessionInfo, SessionRenameAnswer, SessionsPastAnswer, errors, type AgentsListAnswer, type KernelContext, type ModuleManifest, type Origin, type SessionEvent } from '@agents-io/protocol';
import { SqliteSessionLog, TOPIC_KEY } from '@agents-io/session';
import type { FakeTurnScript } from '@agents-io/testkit';
import { FEATURES, LocalClient, ModuleRegistry, SessionIndex } from '@agents-io/kernel';
import { builtinModules } from '../src/bundle.js';
import { exitCodeFor } from '../src/cli.js';
import { cli } from './cli-helpers.js';
import { cleanups, daemon, tmp, until, type World } from './helpers.js';

/*
 * Explicit session titles (feature `session.rename`, INVARIANTS SI-2; docs/HOSTS.md §4.30;
 * docs/design/session-info §2) and zero-log-read AdminSession (SI-1, step 1c): a person's title
 * is written as `session.titled` in the session log, folded into the session index, shown across
 * every listing, `/status`, `/topics`, cards and `AdminSession`, cleared back to the fallback order,
 * and checked by U20 (`outbound.scoped`) before entering a scoped conversation.
 */

const OWNER: Origin = { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'device_only', via: 'test', adapter: 'test' };
const DISPLAY: Origin = { kind: 'peer', principal: { id: 'external:display', labels: ['external'] }, evidence: 'shared_secret', via: 'display', adapter: 'display' };
const alice = { channelUserId: 'alice', evidence: 'platform_signed' as const };
const bob = { channelUserId: 'bob', evidence: 'platform_signed' as const };
const dm = { conversation: { id: 'c-alice', kind: 'dm' as const } };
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

async function world(o: { dir?: string; backends?: boolean; raw?: Record<string, unknown> } = {}) {
  let k!: KernelContext;
  const probe: ModuleManifest<undefined> = { id: 'probe', kind: 'feature', setup: (ctx) => ((k = ctx), {}) };
  const w = await daemon({
    ...(o.dir ? { dir: o.dir } : {}),
    raw: { ...raw(), ...(o.backends ? { backends: { web: {} } } : {}), ...(o.raw ?? {}) },
    script,
    moduleRegistry: new ModuleRegistry([...builtinModules.modules, probe]),
  });
  return { w, k: () => k };
}

const turns = (w: World, key: string) => w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'turn.completed').length;
const settled = (w: World, key: string, n = 1) => until(() => w.gw.sessions().find((s) => s.sessionKey === key)?.state === 'idle' && turns(w, key) >= n);
const titledEvents = (w: World, key: string) =>
  w.gw.hub.log
    .read(key, 0)
    .filter((e): e is SessionEvent & { body: { t: 'session.titled' } } => e.body.t === 'session.titled')
    .map((e) => e.body);

const cardTitles = (w: World) =>
  w.chat.sent.flatMap((s) => [s.msg, ...s.edits]).map((m) => ((m.channelData as Record<string, unknown> | undefined)?.[TOPIC_KEY] as { title?: string } | undefined)?.title).filter((t): t is string => t !== undefined);

describe('AdminSession from index without whole-log reads (step 1c)', () => {
  it('AdminSession populates topic, conversation, lastEventAt, title, and titleSource with zero log reads, also after restart #SI-1', async () => {
    const { w, k } = await world();
    await w.chat.inject({ ...dm, sender: alice, text: 'hello from chat' });
    await until(() => w.gw.topics.list({ conversation: 'fake:default:c-alice' }).length === 1);
    const topic = w.gw.topics.list({ conversation: 'fake:default:c-alice' })[0]!;
    await settled(w, topic.sessionKey);

    const check = (gw: World['gw'], ctx: KernelContext) => {
      const read = vi.spyOn(gw.hub.log, 'read');
      const admin = gw.adminSessions();
      const listed = gw.sessions();
      const viaCtx = ctx.sessions.list();
      expect(read).not.toHaveBeenCalled();
      read.mockRestore();

      const row = admin.sessions.find((s) => s.sessionKey === topic.sessionKey)!;
      expect(row).toBeDefined();
      expect(row.topic).toMatchObject({ id: topic.id, sessionKey: topic.sessionKey, title: 'hello from chat' });
      expect(row.conversation).toBe('fake:default:c-alice');
      expect(row.lastEventAt).toBe(row.lastAt);
      expect(row.title).toBe('hello from chat');
      expect(listed.find((s) => s.sessionKey === topic.sessionKey)?.title).toBe('hello from chat');
      expect(viaCtx.find((s) => s.sessionKey === topic.sessionKey)?.topic?.id).toBe(topic.id);
    };

    check(w.gw, k());
    await w.stop();
    const again = await world({ dir: w.dir });
    check(again.w.gw, again.k());
  });
});

describe('session.rename', () => {
  it('keeps reach self-names across restart without taking a supplied, topic or personal title #SI-2 #RF-21', async () => {
    const asSession = async (w: World, sessionKey: string) => {
      const { token } = w.gw.sessionTokens.mint({ hostId: 'h_aaaaaaaaaaaaaaaa', sessionKey, agent: 'coder', machineId: null, bid: null });
      const client = await LocalClient.connect(w.config.socketPath, { token });
      cleanups.push(() => client.close());
      return {
        rename: (title: string | null) => client.call<SessionRenameAnswer>('session.rename', { title }),
        titles: async () => new Map((await client.call<AgentsListAnswer>('agents.list', {})).agents.map(a => [a.session, a.title])),
      };
    };
    const { w, k } = await world();
    const owner = await w.client();
    const { sessionKey: key } = await owner.createSession({ title: 'Build notes' });
    await w.chat.inject({ ...dm, sender: alice, text: 'Release plan' });
    const topic = await until(() => w.gw.topics.list({ conversation: 'fake:default:c-alice' })[0]);
    await settled(w, topic.sessionKey);
    const build = await asSession(w, key);
    const release = await asSession(w, topic.sessionKey);
    const lastAt = () => w.gw.sessions().find(s => s.sessionKey === key)?.lastAt;
    const before = lastAt();
    const supplied = { sessionKey: key, title: 'Build notes', titleSource: 'session' };
    expect(await build.rename('  Check\tbuilds ')).toEqual(supplied);
    expect(await build.rename('Check builds')).toEqual(supplied);
    expect(titledEvents(w, key)).toHaveLength(1);
    expect(lastAt()).toBe(before);
    expect(await release.rename('Check releases')).toMatchObject({ title: 'Release plan', titleSource: 'topic' });
    expect(k().topics.siblings(topic.sessionKey).find(t => t.id === topic.id)?.title).toBe('Release plan');
    expect(await k().topics.setAutoTitle(topic.id, 'Release plan', 'Release schedule')).toBe(true);
    expect(cardTitles(w)).not.toContain('Check releases');
    expect((await build.titles()).get(topic.sessionKey)).toBe('Check releases');
    await owner.renameSession(key, 'My notes');
    expect((await release.titles()).get(key)).toBe('Check builds');
    expect(await build.rename('Investigate failures')).toMatchObject({ title: 'My notes', titleSource: 'explicit' });
    expect(w.gw.hub.log.read(key, 0).at(-1)).toMatchObject({ visibility: 'internal', body: { t: 'session.titled', by: `session:${key}` } });
    await w.stop();

    const again = await world({ dir: w.dir });
    const restarted = await asSession(again.w, key);
    const titles = await restarted.titles();
    expect(titles.get(key)).toBe('Investigate failures');
    expect(titles.get(topic.sessionKey)).toBe('Check releases');
    expect(again.w.gw.titleOf(topic.sessionKey)).toEqual({ title: 'Release schedule', titleSource: 'topic' });
    expect(await restarted.rename(null)).toMatchObject({ title: 'My notes', titleSource: 'explicit' });
    expect((await restarted.titles()).get(key)).toBeUndefined();
    expect(await (await again.w.client()).renameSession(key, null)).toEqual(supplied);
  });

  it('writes one session.titled per change, clears back through fallback order (topic -> session -> first_message -> none), and advertises feature #SI-2', async () => {
    const { w } = await world();
    const c = await w.client();
    expect(await c.features()).toContain('session.rename');
    expect(FEATURES).toContain('session.rename');

    // Session with first_message only.
    await c.input('s-first', 'initial prompt line');
    await settled(w, 's-first');
    expect(w.gw.sessions().find((s) => s.sessionKey === 's-first')).toMatchObject({ title: 'initial prompt line', titleSource: 'first_message' });

    const r1 = await c.renameSession('s-first', 'Release prep');
    expect(errors(SessionRenameAnswer, r1)).toEqual([]);
    expect(r1).toEqual({ sessionKey: 's-first', title: 'Release prep', titleSource: 'explicit' });
    // Renaming to the same title writes no second event.
    expect(await c.renameSession('s-first', 'Release prep')).toEqual(r1);
    expect(titledEvents(w, 's-first')).toEqual([{ t: 'session.titled', title: 'Release prep', titleSource: 'explicit', by: 'me' }]);

    // Clear falls back to first_message; clearing again writes no second event.
    const cleared1 = await c.renameSession('s-first', null);
    expect(cleared1).toEqual({ sessionKey: 's-first', title: 'initial prompt line', titleSource: 'first_message' });
    expect(await c.renameSession('s-first', null)).toEqual(cleared1);
    expect(titledEvents(w, 's-first')).toEqual([
      { t: 'session.titled', title: 'Release prep', titleSource: 'explicit', by: 'me' },
      { t: 'session.titled', title: null, titleSource: 'first_message', by: 'me' },
    ]);

    // Session created with a create title (`session`), no first_message yet.
    const created = await c.createSession({ title: 'Create title' });
    expect(w.gw.sessions().find((s) => s.sessionKey === created.sessionKey)).toMatchObject({ title: 'Create title', titleSource: 'session' });
    await c.renameSession(created.sessionKey, 'Explicit over create');
    expect(w.gw.sessions().find((s) => s.sessionKey === created.sessionKey)).toMatchObject({ title: 'Explicit over create', titleSource: 'explicit' });
    expect(await c.renameSession(created.sessionKey, null)).toEqual({ sessionKey: created.sessionKey, title: 'Create title', titleSource: 'session' });

    // Session with no fallback title at all (`createSession` without title or input).
    const bare = await c.createSession({});
    expect(w.gw.sessions().find((s) => s.sessionKey === bare.sessionKey)?.title).toBeUndefined();
    expect(await c.renameSession(bare.sessionKey, 'Now named')).toEqual({ sessionKey: bare.sessionKey, title: 'Now named', titleSource: 'explicit' });
    const clearedBare = await c.renameSession(bare.sessionKey, null);
    expect(clearedBare).toEqual({ sessionKey: bare.sessionKey });
    expect(clearedBare.title).toBeUndefined();
    expect(clearedBare.titleSource).toBeUndefined();
  });

  it('index rebuild preserves renamed_title (also after log trim), and rebuild after clear does not resurrect an old title #SI-2 #PL-6', async () => {
    const { w } = await world();
    const c = await w.client();
    await c.input('s-keep', 'first line');
    await c.input('s-clear', 'other line');
    await settled(w, 's-keep');
    await settled(w, 's-clear');
    await c.renameSession('s-keep', 'Kept across rebuild');
    await c.renameSession('s-clear', 'Temporary name');
    await c.renameSession('s-clear', null);
    await w.stop();

    // 1) Drop index completely and rebuild from full log.
    const db = new DatabaseSync(w.config.logPath);
    db.exec('DROP TABLE session_index');
    db.close();
    const again = await world({ dir: w.dir });
    expect(again.w.gw.sessions().find((s) => s.sessionKey === 's-keep')).toMatchObject({ title: 'Kept across rebuild', titleSource: 'explicit' });
    expect(again.w.gw.sessions().find((s) => s.sessionKey === 's-clear')).toMatchObject({ title: 'other line', titleSource: 'first_message' });
    await again.w.stop();

    // 2) Trim all session.titled events from the log and call rebuild(): kept title survives, cleared title is NOT resurrected.
    const log2 = new SqliteSessionLog({ path: w.config.logPath });
    log2.db.prepare("DELETE FROM events WHERE json_extract(json, '$.body.t') = 'session.titled'").run();
    const idx = new SessionIndex(log2.db, {
      heads: () => log2.heads(),
      read: (k, from) => log2.read(k, from),
      tables: () => ({}),
      tableSessions: () => [],
      boundHarness: () => undefined,
    });
    idx.rebuild('s-keep');
    idx.rebuild('s-clear');
    expect(idx.get('s-keep')?.renamedTitle).toBe('Kept across rebuild');
    expect(idx.get('s-clear')?.renamedTitle).toBeUndefined();
    log2.close();
  });

  it('same title in sessions, sessions.past (explicit only when declared), AdminSession, /status, and card header #SI-2', async () => {
    const { w } = await world();
    const c = await w.client();
    await w.chat.inject({ ...dm, sender: alice, text: 'first chat turn' });
    await until(() => w.gw.topics.list({ conversation: 'fake:default:c-alice' }).length === 1);
    const topic = w.gw.topics.list({ conversation: 'fake:default:c-alice' })[0]!;
    await settled(w, topic.sessionKey);

    await c.renameSession(topic.sessionKey, 'Sprint review');

    // sessions & AdminSession.
    const listed = (await c.sessions()).find((s) => s.sessionKey === topic.sessionKey)!;
    expect(errors(SessionInfo, listed)).toEqual([]);
    expect(listed).toMatchObject({ title: 'Sprint review', titleSource: 'explicit' });
    expect(w.gw.adminSessions().sessions.find((s) => s.sessionKey === topic.sessionKey)).toMatchObject({
      title: 'Sprint review',
      titleSource: 'explicit',
      topic: expect.objectContaining({ title: 'Sprint review' }),
    });

    // sessions.past: without declares -> 'session'; with declares: ['session.rename'] -> 'explicit'.
    const pastLegacy = await c.sessionsPast();
    expect(errors(SessionsPastAnswer, pastLegacy)).toEqual([]);
    expect(pastLegacy.sessions.find((e) => e.hosted?.sessionKey === topic.sessionKey)).toMatchObject({
      title: 'Sprint review',
      titleSource: 'session',
    });
    const pastDeclared = await c.sessionsPast({ declares: ['session.rename'] });
    expect(errors(SessionsPastAnswer, pastDeclared)).toEqual([]);
    expect(pastDeclared.sessions.find((e) => e.hosted?.sessionKey === topic.sessionKey)).toMatchObject({
      title: 'Sprint review',
      titleSource: 'explicit',
    });

    // Card header updated on rename.
    await until(() => cardTitles(w).includes('Sprint review'));

    // /status shows the new title.
    const beforeSent = w.chat.sent.length;
    await w.chat.inject({ ...dm, sender: alice, text: '/status' });
    await until(() => w.chat.sent.length > beforeSent);
    const statusText = w.chat.sent.at(-1)!.msg.text ?? '';
    expect(statusText).toContain('topic Sprint review');
  });

  it('topic session: leaves topic table untouched, overlays /topics + topic.list + topic.changed + siblings, skips setAutoTitle, and --clear restores topic title #SI-2', async () => {
    const { w, k } = await world();
    const c = await w.client();
    await w.chat.inject({ ...dm, sender: alice, text: 'original topic' });
    await until(() => w.gw.topics.list({ conversation: 'fake:default:c-alice' }).length === 1);
    const topic = w.gw.topics.list({ conversation: 'fake:default:c-alice' })[0]!;
    await settled(w, topic.sessionKey);

    await c.renameSession(topic.sessionKey, 'Owner title');
    // Underlying topic table is NOT modified.
    expect(w.gw.topics.list({ conversation: 'fake:default:c-alice' })[0]!.title).toBe('original topic');
    // KernelContext.topics.siblings (used by MCP session_list), topic.list frame, and /topics all show the person's title.
    expect(k().topics.siblings(topic.sessionKey).find((t) => t.id === topic.id)?.title).toBe('Owner title');
    const topicList = await c.exchange({ type: 'topic.list', sessionKey: topic.sessionKey });
    expect(topicList).toMatchObject({ ok: true, value: [expect.objectContaining({ id: topic.id, title: 'Owner title' })] });

    const beforeTopics = w.chat.sent.length;
    await w.chat.inject({ ...dm, sender: alice, text: '/topics' });
    await until(() => w.chat.sent.length > beforeTopics);
    expect(w.chat.sent.at(-1)!.msg.text).toContain('Owner title');

    // Switching away and back emits topic.changed with the person's title.
    const rot = await c.exchange({ type: 'topic.switch', conversation: 'fake:default:c-alice', new: { title: 'second topic' } });
    expect(rot).toMatchObject({ ok: true });
    await c.exchange({ type: 'topic.switch', conversation: 'fake:default:c-alice', topicId: topic.id });
    const topicChanged = w.gw.hub.log
      .read(topic.sessionKey, 0)
      .filter((e): e is SessionEvent & { body: { t: 'topic.changed' } } => e.body.t === 'topic.changed')
      .at(-1);
    expect(topicChanged?.body.title).toBe('Owner title');

    // setAutoTitle skips an explicitly renamed session.
    expect(await k().topics.setAutoTitle(topic.id, 'original topic', 'Model auto title')).toBe(false);
    expect(w.gw.topics.list({ conversation: 'fake:default:c-alice' }).find((t) => t.id === topic.id)?.title).toBe('original topic');
    expect((await c.sessions()).find((s) => s.sessionKey === topic.sessionKey)?.title).toBe('Owner title');

    // Clearing restores the topic title and allows setAutoTitle again.
    expect(await c.renameSession(topic.sessionKey, null)).toEqual({ sessionKey: topic.sessionKey, title: 'original topic', titleSource: 'topic' });
    expect(await k().topics.setAutoTitle(topic.id, 'original topic', 'Model auto title')).toBe(true);
    expect(w.gw.topics.list({ conversation: 'fake:default:c-alice' }).find((t) => t.id === topic.id)?.title).toBe('Model auto title');
  });

  it('authorisation and refusals: owner/host/holder allowed; outsider forbidden (not_holder); backend key forbidden (backend_key); run: unsupported; unknown not_found #SI-2', async () => {
    const { w, k } = await world({ backends: true });
    const c = await w.client();
    await c.input('mine', 'hello');
    await settled(w, 'mine');
    expect(await k().sessions.create({ opId: 'd-ren-1', sessionKey: 'display:x', input: text('display turn') }, DISPLAY)).toMatchObject({ ok: true });
    await settled(w, 'display:x');

    // Holder plugin may rename its own session, not owner's.
    expect(await k().sessions.rename('display:x', 'Display named', DISPLAY)).toMatchObject({
      ok: true,
      value: { sessionKey: 'display:x', title: 'Display named', titleSource: 'explicit' },
    });
    expect(await k().sessions.rename('mine', 'No', DISPLAY)).toMatchObject({
      ok: false,
      code: 'forbidden',
      detail: { reason: 'not_holder' },
    });
    expect(await k().sessions.rename('mine', 'No', { ...DISPLAY, principal: null })).toMatchObject({
      ok: false,
      code: 'forbidden',
      detail: { reason: 'not_holder' },
    });

    // Once the owner talks in it, the plugin no longer holds it.
    await c.input('display:x', 'owner takes over');
    await settled(w, 'display:x', 2);
    expect(await k().sessions.rename('display:x', 'Too late', DISPLAY)).toMatchObject({
      ok: false,
      code: 'forbidden',
      detail: { reason: 'not_holder' },
    });

    // Owner and host connections may rename any session; an external module without ownerBy cannot spoof an owner origin (ID-10).
    await expect(k().sessions.rename('display:x', 'Spoofed', OWNER)).rejects.toThrow(/refused origin/);
    expect(await c.renameSession('display:x', 'Owner renamed')).toMatchObject({ title: 'Owner renamed', titleSource: 'explicit' });
    const h = await w.host({ name: 'board' });
    expect(await h.exchange({ type: 'session.rename', sessionKey: 'mine', title: 'Host renamed' })).toMatchObject({
      ok: true,
      value: { sessionKey: 'mine', title: 'Host renamed', titleSource: 'explicit' },
    });
    expect(titledEvents(w, 'mine')).toEqual([{ t: 'session.titled', title: 'Host renamed', titleSource: 'explicit', by: 'host:board' }]);

    // Backend key -> forbidden (backend_key).
    const { c: b } = await w.backend('web');
    expect(await b.exchange({ type: 'session.rename', sessionKey: 'mine', title: 'Backend try' })).toMatchObject({
      ok: false,
      error: { code: 'forbidden', detail: { reason: 'backend_key' } },
    });

    // run: -> unsupported; unknown -> not_found.
    expect(await c.exchange({ type: 'session.rename', sessionKey: 'run:r1', title: 'Nope' })).toMatchObject({
      ok: false,
      error: { code: 'unsupported' },
    });
    expect(await c.exchange({ type: 'session.rename', sessionKey: 'nobody', title: 'Nope' })).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
  });

  it('renaming an archived session keeps it archived and does not move lastAt; opId replay returns kept answer with replayed: true #SI-2', async () => {
    const { w } = await world();
    const c = await w.client();
    await c.input('s1', 'hello');
    await settled(w, 's1');
    const arch = await c.archive('s1');
    const beforeLastAt = (await c.sessions({ archived: 'only' }))[0]!.lastAt;
    const beforeAdminLastAt = w.gw.adminSessions().sessions.find((s) => s.sessionKey === 's1')!.lastEventAt;

    await new Promise((r) => setTimeout(r, 15));
    const first = await c.exchange({ type: 'session.rename', sessionKey: 's1', title: 'Archived title', opId: 'ren-op-1' });
    expect(first).toMatchObject({
      ok: true,
      opId: 'ren-op-1',
      seq: expect.any(Number),
      value: { sessionKey: 's1', title: 'Archived title', titleSource: 'explicit' },
    });
    // Still archived, timestamps unchanged.
    expect(await c.sessions()).toEqual([]);
    const only = await c.sessions({ archived: 'only' });
    expect(only[0]).toMatchObject({ sessionKey: 's1', archivedAt: arch.archivedAt, lastAt: beforeLastAt, title: 'Archived title', titleSource: 'explicit' });
    expect(w.gw.adminSessions().sessions.find((s) => s.sessionKey === 's1')?.lastEventAt).toBe(beforeAdminLastAt);

    // Change title to something else, then replay the original opId: gets kept answer and writes no event.
    await c.renameSession('s1', 'Second title');
    const countBefore = titledEvents(w, 's1').length;
    const replay = await c.exchange({ type: 'session.rename', sessionKey: 's1', title: 'Archived title', opId: 'ren-op-1' });
    expect(replay).toMatchObject({
      ok: true,
      replayed: true,
      value: { sessionKey: 's1', title: 'Archived title', titleSource: 'explicit' },
    });
    expect(titledEvents(w, 's1').length).toBe(countBefore);
  });

  it('U20 outbound.scoped: host hold keeps fallback on scoped conversation card/status/topics while frame & CLI see new title; allow updates it; re-asked after restart; /rename in-conversation bypasses host check #SI-2 #DL-7', async () => {
    const { w } = await world();
    // Run the first turn before the route comes into scope so it renders as a card (as in exit-kinds.test.ts).
    await w.chat.inject({ ...dm, sender: alice, text: 'initial question' });
    await until(() => w.gw.topics.list({ conversation: 'fake:default:c-alice' }).length === 1);
    const topic = w.gw.topics.list({ conversation: 'fake:default:c-alice' })[0]!;
    await settled(w, topic.sessionKey);

    const h = await w.client();
    const asked: Record<string, unknown>[] = [];
    let verdict: unknown = { verdict: 'hold', reason: 'not for this channel' };
    h.onRequest('policy', (f) => {
      const a = (f as { args: Record<string, unknown> }).args;
      asked.push(a);
      return a.kind === 'title' ? verdict : { verdict: 'allow' };
    });
    await h.hello({
      token: w.gw.token,
      name: 'guard',
      callouts: ['outbound.scoped'],
      outboundScope: { routes: [{ channel: 'fake', account: 'default', conversationId: 'c-alice' }] },
    } as never);

    // Rename from outside the scoped conversation while host holds titles.
    const c = await w.client();
    const ans = await c.renameSession(topic.sessionKey, 'Internal codename');
    expect(ans).toEqual({ sessionKey: topic.sessionKey, title: 'Internal codename', titleSource: 'explicit' });
    // Frame and CLI see the new title.
    expect((await c.sessions()).find((s) => s.sessionKey === topic.sessionKey)?.title).toBe('Internal codename');
    // Host was asked with kind: 'title'.
    expect(asked.filter((a) => a.kind === 'title')).toEqual([
      expect.objectContaining({ kind: 'title', content: { text: 'Internal codename' }, to: expect.objectContaining({ conversationId: 'c-alice' }) }),
    ]);
    // Card, /status, and /topics still show fallback ('initial question').
    expect(cardTitles(w)).not.toContain('Internal codename');
    const beforeStatus = w.chat.sent.length;
    await w.chat.inject({ ...dm, sender: alice, text: '/status' });
    await until(() => w.chat.sent.length > beforeStatus);
    expect(w.chat.sent.at(-1)!.msg.text).toContain('topic initial question');
    expect(w.chat.sent.at(-1)!.msg.text).not.toContain('Internal codename');
    const beforeTopics = w.chat.sent.length;
    await w.chat.inject({ ...dm, sender: alice, text: '/topics' });
    await until(() => w.chat.sent.length > beforeTopics);
    expect(w.chat.sent.at(-1)!.msg.text).toContain('initial question');
    expect(w.chat.sent.at(-1)!.msg.text).not.toContain('Internal codename');

    // Now allow titles and rename to a new value: card, /status, /topics update.
    verdict = { verdict: 'allow' };
    await c.renameSession(topic.sessionKey, 'Public title');
    await until(() => cardTitles(w).includes('Public title'));
    const beforeStatus2 = w.chat.sent.length;
    await w.chat.inject({ ...dm, sender: alice, text: '/status' });
    await until(() => w.chat.sent.length > beforeStatus2);
    expect(w.chat.sent.at(-1)!.msg.text).toContain('topic Public title');

    // /rename typed directly in that conversation does NOT ask the host.
    const titleAsksBefore = asked.filter((a) => a.kind === 'title').length;
    const beforeRenameReply = w.chat.sent.length;
    await w.chat.inject({ ...dm, sender: alice, text: '/rename Typed in chat' });
    await until(() => w.chat.sent.length > beforeRenameReply);
    expect(w.chat.sent.at(-1)!.msg.text).toContain('Typed in chat');
    expect(asked.filter((a) => a.kind === 'title').length).toBe(titleAsksBefore);
    await until(() => cardTitles(w).includes('Typed in chat'));

    // After restart, in-memory U20 approval is gone: host is asked again once when rendering /status.
    await w.stop();
    const again = await world({ dir: w.dir });
    const h2 = await again.w.client();
    const asked2: Record<string, unknown>[] = [];
    h2.onRequest('policy', (f) => {
      const a = (f as { args: Record<string, unknown> }).args;
      asked2.push(a);
      return a.kind === 'title' ? { verdict: 'allow' } : { verdict: 'allow' };
    });
    await h2.hello({
      token: again.w.gw.token,
      name: 'guard',
      callouts: ['outbound.scoped'],
      outboundScope: { routes: [{ channel: 'fake', account: 'default', conversationId: 'c-alice' }] },
    } as never);

    const beforeAfterRestart = again.w.chat.sent.length;
    await again.w.chat.inject({ ...dm, sender: alice, text: '/status' });
    await until(() => again.w.chat.sent.length > beforeAfterRestart);
    expect(asked2.filter((a) => a.kind === 'title')).toHaveLength(1);
    expect(again.w.chat.sent.at(-1)!.msg.text).toContain('topic Typed in chat');
    // Second /status uses cached decision: still 1 ask.
    const beforeSecond = again.w.chat.sent.length;
    await again.w.chat.inject({ ...dm, sender: alice, text: '/status' });
    await until(() => again.w.chat.sent.length > beforeSecond);
    expect(asked2.filter((a) => a.kind === 'title')).toHaveLength(1);
  });

  it('strips control and bidi override chars, collapses newlines/tabs, rejects empty or >200 chars with invalid_frame; CLI aio rename & /rename work #SI-2', async () => {
    const { w } = await world();
    const c = await w.client();
    await c.input('s1', 'hello');
    await settled(w, 's1');

    // Cleaning: newlines/tabs collapsed, C0/DEL/C1 and bidi overrides stripped, ends trimmed; lone surrogates normalized for idempotence.
    const cleaned = await c.renameSession('s1', '  \u202Ehello\t\nworld\u0007\u007F\u2066  ');
    expect(cleaned).toEqual({ sessionKey: 's1', title: 'hello world', titleSource: 'explicit' });
    const surr1 = await c.renameSession('s1', 'hi\uD800there');
    const surrEventsBefore = titledEvents(w, 's1').length;
    expect(await c.renameSession('s1', 'hi\uD800there')).toEqual(surr1);
    expect(titledEvents(w, 's1').length).toBe(surrEventsBefore);

    // Empty after cleaning -> invalid_frame (empty).
    expect(await c.exchange({ type: 'session.rename', sessionKey: 's1', title: ' \n\t\u202E\u0000 ' })).toMatchObject({
      ok: false,
      error: { code: 'invalid_frame', detail: { reason: 'empty', max: 200 } },
    });

    // >200 chars -> invalid_frame (too_long).
    expect(await c.exchange({ type: 'session.rename', sessionKey: 's1', title: 'a'.repeat(201) })).toMatchObject({
      ok: false,
      error: { code: 'invalid_frame', detail: { reason: 'too_long', max: 200 } },
    });

    // CLI: aio rename, aio sessions title column, --clear, --json, exit codes 0/2/65.
    const sock = ['--socket', w.config.socketPath];
    const set = await cli(['rename', ...sock, 's1', 'CLI', 'title']);
    expect(set.code, set.err).toBe(0);
    expect(set.out).toBe('s1: CLI title\n');

    const listed = await cli(['sessions', ...sock]);
    expect(listed.out).toContain('\tCLI title\t');

    const cleared = await cli(['rename', ...sock, 's1', '--clear', '--json']);
    expect(cleared.code, cleared.err).toBe(0);
    expect(JSON.parse(cleared.out)).toEqual({ sessionKey: 's1', title: 'hello', titleSource: 'first_message' });

    const notFound = await cli(['rename', ...sock, 'nope', 'Title']);
    expect(notFound.code).toBe(65);
    expect(notFound.err).toMatch(/^not_found:/);

    const tooLong = await cli(['rename', ...sock, 's1', 'x'.repeat(201)]);
    expect(tooLong.code).toBe(65);
    expect(tooLong.err).toMatch(/^invalid_frame:/);

    await expect(cli(['rename', ...sock])).rejects.toSatisfy((e: unknown) => exitCodeFor(e) === 2);
    await expect(cli(['rename', ...sock, 's1', '--clear', 'extra'])).rejects.toSatisfy((e: unknown) => exitCodeFor(e) === 2);

    // Chat /rename & /rename --clear, and outsider refusal.
    await w.chat.inject({ ...dm, sender: alice, text: 'chat session' });
    await until(() => w.gw.topics.list({ conversation: 'fake:default:c-alice' }).length === 1);
    const topic = w.gw.topics.list({ conversation: 'fake:default:c-alice' })[0]!;
    await settled(w, topic.sessionKey);

    const before1 = w.chat.sent.length;
    await w.chat.inject({ ...dm, sender: alice, text: '/rename Chat title' });
    await until(() => w.chat.sent.length > before1);
    expect(w.chat.sent.at(-1)!.msg.text).toContain('Chat title');
    expect((await c.sessions()).find((s) => s.sessionKey === topic.sessionKey)).toMatchObject({ title: 'Chat title', titleSource: 'explicit' });

    const before2 = w.chat.sent.length;
    await w.chat.inject({ ...dm, sender: alice, text: '/rename --clear' });
    await until(() => w.chat.sent.length > before2);
    expect((await c.sessions()).find((s) => s.sessionKey === topic.sessionKey)).toMatchObject({ title: 'chat session', titleSource: 'topic' });

    // Non-owner's /rename in chat does not rename the owner's session (not an owner command for them).
    await w.chat.inject({ conversation: { id: 'c-alice', kind: 'group' }, sender: bob, addressed: true, text: '/rename Intruder' });
    await new Promise((r) => setTimeout(r, 40));
    expect((await c.sessions()).find((s) => s.sessionKey === topic.sessionKey)?.title).toBe('chat session');

    // Older daemon without feature `session.rename`: CLI exits 69 (not 65).
    const oldSock = join(tmp(), 'old.sock');
    const oldServer = createServer((sock) => {
      let buf = '';
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line.trim()) continue;
          const req = JSON.parse(line) as { id: string; type: string };
          const res = req.type === 'client.features'
            ? { v: 1, type: 'result', id: req.id, ok: true, value: { features: ['session.archive'] } }
            : { v: 1, type: 'result', id: req.id, ok: false, error: { code: 'invalid_frame', message: 'unknown frame type' } };
          sock.write(JSON.stringify(res) + '\n');
        }
      });
    });
    await new Promise<void>((resolve) => oldServer.listen(oldSock, resolve));
    cleanups.push(() => new Promise<void>((resolve) => oldServer.close(() => resolve())));
    const older = await cli(['rename', '--socket', oldSock, 's1', 'New title']);
    expect(older.code).toBe(69);
    expect(older.err).toContain('no session.rename');
  });
});
