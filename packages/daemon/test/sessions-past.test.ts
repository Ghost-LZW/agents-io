import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SessionsPastAnswer, errors, type HarnessAdapter, type SessionEvent, type KernelContext, type ModuleManifest, type NativePast, type Origin, type PastSession, type PlacementObserved } from '@agents-io/protocol';
import type { FakeTurnScript } from '@agents-io/testkit';
import { FEATURES, ModuleRegistry, PAST_REMOTE_BUDGET, shortenHome } from '@agents-io/kernel';
import { claudePastSessions, claudeProjectSlug } from '@agents-io/harness-claude-code';
import { codexPastSessions } from '@agents-io/harness-codex';
import { builtinModules } from '../src/bundle.js';
import { pastQuery } from '../src/owner-commands.js';
import { cli } from './cli-helpers.js';
import { daemon, until, type World } from './helpers.js';

/*
 * Earlier sessions (feature `sessions.past`, INVARIANTS PL-10; docs/HOSTS.md §4.23): the sessions
 * this daemon hosted, from the session index, and the harness's own sessions on this machine, from
 * a fake Claude config dir (and a fake Codex home) in a temporary directory, merged newest first,
 * a native session a hosted one is bound to listed once; paging, filters, who may, refusals,
 * `KernelContext.sessions.past`, `aio sessions --past` and the chat `/past`.
 */

const OWNER: Origin = { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'device_only', via: 'test', adapter: 'test' };
const DISPLAY: Origin = { kind: 'human', principal: { id: 'external:display', labels: ['external'] }, evidence: 'device_only', via: 'display', adapter: 'display' };
const alice = { channelUserId: 'alice', evidence: 'platform_signed' as const };
const line = (v: unknown) => `${JSON.stringify(v)}\n`;
const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });

/** Binds the native session `hosted-native` (as a real harness does), then echoes. */
const script: FakeTurnScript = async (t) => {
  t.emit({ t: 'session.bound', nativeId: 'hosted-native' });
  const said = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
  t.emit({ t: 'text.snapshot', text: `echo: ${said}`, final: true }, { audience: 'answer' });
};

const raw = () => ({
  harnesses: { cc: { use: 'claude-code' } },
  agents: { coder: { harness: 'cc', sessionParams: { cwdRoots: ['work'], envKeys: [] } } },
  defaultAgent: 'coder',
  topicTitles: { enabled: false },
});

/** A fake Claude config dir: transcripts in `cwd` at `at` (ms), named `id`. */
function claudeDir() {
  const dir = mkdtempSync(join(tmpdir(), 'aio-past-claude-'));
  const put = (cwd: string, id: string, title: string, at: number) => {
    const folder = join(dir, 'projects', claudeProjectSlug(cwd));
    mkdirSync(folder, { recursive: true });
    const p = join(folder, `${id}.jsonl`);
    writeFileSync(p, line({ type: 'user', cwd, timestamp: new Date(at - 60_000).toISOString(), message: { role: 'user', content: title } }) + line({ type: 'assistant', cwd, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }));
    utimesSync(p, at / 1000, at / 1000);
  };
  return { dir, put };
}

/** The daemon, its harness listing the fake config dir's sessions; a plugin's kernel context. */
async function world(o: { past?: HarnessAdapter['pastSessions']; dir?: string } = {}) {
  let k!: KernelContext;
  const probe: ModuleManifest<undefined> = { id: 'probe', kind: 'feature', setup: (ctx) => ((k = ctx), {}) };
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'aio-past-'));
  const w = await daemon({ dir, raw: raw(), script, moduleRegistry: new ModuleRegistry([...builtinModules.modules, probe]), ...(o.past ? { declares: { pastSessions: o.past } as never } : {}) });
  return { w, k: () => k, work: join(dir, 'work') };
}

const settled = (w: World, key: string) => until(() => w.gw.sessions().find((s) => s.sessionKey === key)?.state === 'idle' && w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.completed'));
const ids = (a: { sessions: PastSession[] }) => a.sessions.map((s) => s.hosted?.sessionKey ?? `native:${s.nativeId}`);

describe('sessions.past', () => {
  it('lists the hosted sessions (title, times, agent, place) and this machine\'s harness sessions merged newest first; a native session a hosted one is bound to is listed once, as hosted; valid answers; client.features lists sessions.past #PL-10', async () => {
    const cl = claudeDir();
    const now = Date.now();
    const { w, work } = await world({ past: (q) => claudePastSessions(cl.dir, q) });
    cl.put(work, 'n-future', 'Ahead of time', now + 3_600_000);
    cl.put(work, 'n-hour', 'Refactor the parser', now - 3_600_000);
    cl.put(work, 'n-days', 'Add retries', now - 2 * 86_400_000);
    // The native session the hosted ones are bound to: listed as hosted only.
    cl.put(work, 'hosted-native', 'Fix the README', now - 60_000);
    const c = await w.client();
    expect(await c.features()).toContain('sessions.past');
    expect(FEATURES).toContain('sessions.past');
    await c.input('s1', 'Fix the README\nall of it');
    await settled(w, 's1');
    expect((await c.createSession({ opId: 'o-1', title: 'Planned work', input: text('go') })).created).toBe(true);
    const s2 = w.gw.sessions().find((s) => s.sessionKey.startsWith('s:coder:'))!.sessionKey;
    await settled(w, s2);
    const a = await c.sessionsPast();
    expect(errors(SessionsPastAnswer, a)).toEqual([]);
    expect(ids(a)).toEqual(['native:n-future', s2, 's1', 'native:n-hour', 'native:n-days']);
    expect(a.next).toBeUndefined();
    expect(a.partial).toBeUndefined();
    const s1 = a.sessions.find((s) => s.hosted?.sessionKey === 's1')!;
    expect(s1).toEqual({
      hosted: { sessionKey: 's1', agent: 'coder', state: 'idle' },
      machine: 'local',
      cwd: shortenHome(work),
      kind: 'claude-code',
      nativeId: 'hosted-native',
      title: 'Fix the README',
      titleSource: 'first_message',
      createdAt: expect.any(Number),
      lastAt: expect.any(Number),
      // Features `sessions.where` and `session.running` (SI-1, SI-7): badged without a second request.
      hosting: 'headless',
      running: expect.any(Boolean),
      chat: { status: 'adopted' },
      version: expect.any(String),
    });
    expect(a.sessions.find((s) => s.hosted?.sessionKey === s2)).toMatchObject({ title: 'Planned work', titleSource: 'session' });
    // A native entry is never badged `headless`: nothing read what started it (SI-1). No machine here
    // sends an `observed` list (no observe module), so `running` is left out rather than guessed false (SI-7).
    expect(a.sessions[0]).toEqual({ native: {}, machine: 'local', cwd: shortenHome(work), kind: 'claude-code', nativeId: 'n-future', title: 'Ahead of time', titleSource: 'first_message', createdAt: expect.any(Number), lastAt: Math.floor(now + 3_600_000), bytes: expect.any(Number), hosting: 'unknown', chat: { status: 'not_readable', reason: 'not_running', message: 'earlier native session (not running; resume to open)' } });
    expect(a.sessions[0]).not.toHaveProperty('running');
  });

  it('pages by the cursor across both sources: page after page equals one big page; filters: agent, kind, cwd (under), machine #PL-10', async () => {
    const cl = claudeDir();
    const now = Date.now();
    const { w, work } = await world({ past: (q) => claudePastSessions(cl.dir, q) });
    const c = await w.client();
    for (const key of ['a', 'b', 'c']) {
      await c.input(key, `hello ${key}`);
      await settled(w, key);
    }
    for (let i = 0; i < 5; i++) cl.put(work, `n${i}`, `native ${i}`, now - i * 1000 + (i % 2 ? 5_000 : -5_000));
    cl.put(join(work, 'sub'), 'deep', 'In a subdirectory', now - 100_000);
    cl.put('/elsewhere/x', 'far', 'Far away', now - 200_000);
    const big = await c.sessionsPast({ limit: 100 });
    expect(big.sessions).toHaveLength(10);
    for (const limit of [1, 2, 3, 4]) {
      const pages: string[] = [];
      let before: string | undefined;
      for (let n = 0; n < 20; n++) {
        const r = await c.sessionsPast({ limit, ...(before ? { before } : {}) });
        pages.push(...ids(r));
        if (!r.next) break;
        before = r.next;
      }
      expect(pages).toEqual(ids(big));
    }
    // The agent's hosted sessions and the native ones in its directory; a kind; a directory, with and without under; this machine.
    expect(ids(await c.sessionsPast({ agent: 'coder', limit: 100 })).sort()).toEqual(['a', 'b', 'c', 'native:n0', 'native:n1', 'native:n2', 'native:n3', 'native:n4'].sort());
    expect(ids(await c.sessionsPast({ kind: 'codex' }))).toEqual([]);
    expect(ids(await c.sessionsPast({ cwd: '/elsewhere/x' }))).toEqual(['native:far']);
    expect(ids(await c.sessionsPast({ cwd: '/elsewhere', under: true }))).toEqual(['native:far']);
    expect(ids(await c.sessionsPast({ cwd: '/elsewhere' }))).toEqual([]);
    expect(ids(await c.sessionsPast({ cwd: work, limit: 100 })).sort()).toEqual(['a', 'b', 'c', 'native:n0', 'native:n1', 'native:n2', 'native:n3', 'native:n4'].sort());
    expect(ids(await c.sessionsPast({ cwd: work, under: true, limit: 100 }))).toContain('native:deep');
    expect((await c.sessionsPast({ machine: 'local', limit: 100 })).sessions).toHaveLength(10);
  });

  it('entries filtered out at a page\'s end never cut the listing short: native sessions hosted ones were bound to (each id a session was ever bound to), and more than a batch of hosted rows another principal holds #PL-10', async () => {
    const cl = claudeDir();
    const now = Date.now();
    const { w, k, work } = await world({ past: (q) => claudePastSessions(cl.dir, q) });
    for (let i = 0; i < 40; i++) cl.put(work, `n${String(i).padStart(2, '0')}`, `native ${i}`, now - (i + 1) * 60_000);
    const old = now - 100 * 86_400_000;
    const ev = (key: string, ts: number, body: SessionEvent['body']) => w.gw.hub.append(key, { ts, level: 'detail', audience: 'status', durability: 'durable', body });
    // A hosted session the harness bound to n28, then n29, n30, n31 (a new native id mid-way): all are its own.
    ev('hp', old, { t: 'session.placed', agent: 'coder', machine: 'local', kind: 'claude-code', instance: 'cc' });
    for (const [i, id] of ['n28', 'n29', 'n30', 'n31'].entries()) ev('hp', old + 1 + i, { t: 'session.bound', nativeId: id });
    const c = await w.client();
    const listed = (r: { sessions: PastSession[] }) => ids(r).filter((x) => x !== 'hp');
    const want = Array.from({ length: 40 }, (_, i) => `native:n${String(i).padStart(2, '0')}`).filter((x) => !['native:n28', 'native:n29', 'native:n30', 'native:n31'].includes(x));
    expect(listed(await c.sessionsPast({ limit: 100 }))).toEqual(want);
    // A page of 29 fills to 28 from the first answer, then one at a time the next ones are hosted: it goes on past them.
    const first = await c.sessionsPast({ limit: 29 });
    expect(ids(first).at(-1)).toBe('native:n32');
    expect(first.next).toBeDefined();
    for (const limit of [29, 7]) {
      const pages: string[] = [];
      let before: string | undefined;
      for (let n = 0; n < 20; n++) {
        const r = await c.sessionsPast({ limit, ...(before ? { before } : {}) });
        pages.push(...ids(r));
        if (!r.next) break;
        before = r.next;
      }
      expect(pages).toEqual([...want, 'hp']);
    }
    // The display's session, then 70 newer ones it does not hold: its page still finds its own.
    expect(await k().sessions.create({ opId: 'd-1', sessionKey: 'display:x', input: text('the display\'s') }, DISPLAY)).toMatchObject({ ok: true });
    await settled(w, 'display:x');
    const later = Date.now() + 60_000;
    for (let i = 0; i < 70; i++) ev(`o${i}`, later + i, { t: 'session.placed', agent: 'coder', machine: 'local', kind: 'claude-code', instance: 'cc' });
    const mine = await k().sessions.past({}, DISPLAY);
    expect(mine).toMatchObject({ ok: true, value: { sessions: [{ hosted: { sessionKey: 'display:x' } }] } });
    expect((mine as { value: SessionsPastAnswer }).value.next).toBeUndefined();
  });

  it('refusals: an unknown machine, an unknown agent, a cursor this daemon did not give, a relative directory; a backend key forbidden #PL-10', async () => {
    const w = await daemon({ raw: { ...raw(), backends: { web: {} } }, script });
    const c = await w.client();
    const ask = (q: Record<string, unknown>) => c.exchange({ type: 'sessions.past', ...q });
    expect(await ask({ machine: 'nowhere' })).toMatchObject({ ok: false, error: { code: 'machine_unknown', detail: { machine: 'nowhere', machines: ['local'] } } });
    expect(await ask({ agent: 'nobody' })).toMatchObject({ ok: false, error: { code: 'no_agent', detail: { agent: 'nobody', agents: ['coder'] } } });
    expect(await ask({ before: 'c_junk' })).toMatchObject({ ok: false, error: { code: 'invalid_frame', detail: { before: 'c_junk' } } });
    expect(await ask({ cwd: 'src/app' })).toMatchObject({ ok: false, error: { code: 'invalid_frame', detail: { cwd: 'src/app' } } });
    expect(await ask({ limit: 0 })).toMatchObject({ ok: false, error: { code: 'invalid_frame' } });
    const { c: b } = await w.backend('web');
    expect(await b.exchange({ type: 'sessions.past' })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });

  it('KernelContext.sessions.past: an owner\'s call answers as the frame; a display\'s plugin as its own principal gets only the hosted sessions it holds, the native part not_allowed; a host connection gets everything #PL-10', async () => {
    const cl = claudeDir();
    const { w, k, work } = await world({ past: (q) => claudePastSessions(cl.dir, q) });
    cl.put(work, 'n1', 'A native one', Date.now() - 1000);
    const c = await w.client();
    await c.input('mine', 'the owner\'s');
    await settled(w, 'mine');
    expect(await k().sessions.create({ opId: 'd-1', sessionKey: 'display:x', input: text('the display\'s') }, DISPLAY)).toMatchObject({ ok: true });
    await settled(w, 'display:x');
    const frame = await c.sessionsPast();
    const owner = await k().sessions.past({}, OWNER);
    expect(owner).toEqual({ ok: true, value: frame });
    expect(ids(frame).sort()).toEqual(['display:x', 'mine', 'native:n1']);
    const plugin = await k().sessions.past({}, DISPLAY);
    expect(plugin).toMatchObject({ ok: true, value: { sessions: [{ hosted: { sessionKey: 'display:x' }, title: 'the display\'s' }], partial: [{ machine: 'local', reason: 'not_allowed' }] } });
    expect((plugin as { value: SessionsPastAnswer }).value.sessions).toHaveLength(1);
    // Once the owner talks there, it holds it no more.
    await c.input('display:x', 'now mine');
    await until(() => w.gw.hub.log.read('display:x', 0).filter((e) => e.body.t === 'turn.completed').length === 2);
    expect(await k().sessions.past({}, DISPLAY)).toMatchObject({ ok: true, value: { sessions: [] } });
    expect(await k().sessions.past({}, { ...DISPLAY, principal: null })).toMatchObject({ ok: false, code: 'forbidden' });
    const h = await w.host();
    const hosted = await h.exchange({ type: 'sessions.past' });
    expect(hosted).toMatchObject({ ok: true });
    expect(ids((hosted as { value: SessionsPastAnswer }).value).sort()).toEqual(['display:x', 'mine', 'native:n1']);
  });

  it('Codex sessions are listed from its home the same way; a harness whose files cannot be read is partial (failed), the rest still listed #PL-10', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aio-past-codex-'));
    const day = join(home, 'sessions', '2026', '12', '01');
    mkdirSync(day, { recursive: true });
    const id = '00000001-0000-4000-8000-000000000000';
    const p = join(day, `rollout-2026-12-01T10-00-00-${id}.jsonl`);
    writeFileSync(p, line({ type: 'session_meta', payload: { id, cwd: '/w/app', timestamp: '2026-12-01T10:00:00.000Z' } }));
    writeFileSync(join(home, 'session_index.jsonl'), line({ id, thread_name: 'Retry policy' }));
    const { w } = await world({ past: (q) => codexPastSessions(home, q) });
    const c = await w.client();
    expect((await c.sessionsPast()).sessions).toEqual([{ native: {}, machine: 'local', cwd: '/w/app', kind: 'codex', nativeId: id, title: 'Retry policy', titleSource: 'native', createdAt: Date.parse('2026-12-01T10:00:00.000Z'), lastAt: expect.any(Number), bytes: expect.any(Number), hosting: 'unknown', chat: { status: 'not_readable', reason: 'not_running', message: 'earlier native session (not running; resume to open)' } }]);
    const broken = await world({ past: async () => Promise.reject(new Error('EACCES: permission denied')) });
    const bc = await broken.w.client();
    await bc.input('s', 'hi');
    await settled(broken.w, 's');
    expect(await bc.sessionsPast()).toMatchObject({ sessions: [{ hosted: { sessionKey: 's' } }], partial: [{ machine: 'local', reason: 'failed', message: 'cc: EACCES: permission denied' }] });
  });

  it('another machine whose executor does not list its own sessions (no feature past): partial not_yet, never guessed; its hosted sessions are; the agent filter asks only the agent\'s machine #PL-10', async () => {
    const machines: ModuleManifest<undefined> = {
      id: 'box',
      kind: 'feature',
      setup: () => ({ placement: { machines: () => [{ name: 'box-a', self: false, state: 'ready', kinds: ['claude-code'], defaultCwd: '~', instances: [{ target: 'claude', kind: 'claude-code' }], observed: [] }] } }),
    };
    const cl = claudeDir();
    const dir = mkdtempSync(join(tmpdir(), 'aio-past-'));
    const w = await daemon({ dir, raw: raw(), script, moduleRegistry: new ModuleRegistry([...builtinModules.modules, machines]), declares: { pastSessions: (q: Parameters<typeof claudePastSessions>[1]) => claudePastSessions(cl.dir, q) } as never });
    cl.put(join(dir, 'work'), 'n1', 'Here', Date.now() - 1000);
    const c = await w.client();
    const all = await c.sessionsPast();
    expect(ids(all)).toEqual(['native:n1']);
    expect(all.partial).toEqual([{ machine: 'box-a', reason: 'not_yet', message: expect.stringContaining('box-a') }]);
    const there = await c.sessionsPast({ machine: 'box-a' });
    expect(there).toEqual({ sessions: [], partial: [{ machine: 'box-a', reason: 'not_yet', message: expect.any(String) }] });
    const local = await c.sessionsPast({ machine: 'local' });
    expect(local).toEqual({ sessions: [expect.objectContaining({ nativeId: 'n1' })] });
    // The agent runs here: only this machine's are asked, no partial.
    expect((await c.sessionsPast({ agent: 'coder' })).partial).toBeUndefined();
  });

  it('another machine\'s own sessions over the executor link (past.list): titles merged in the one cursor, paged, the directory and kind passed as sent; live from its observed list; an executor without the feature not_yet, one away away; a failing one failed; a caller not allowed them gets not_allowed and no executor is asked #PL-10 #OV-8', async () => {
    const at = Date.now() - 600_000;
    // box-a's own sessions, as its executor answers past.list (newest first, `<kind>:<id>` ascending).
    const remote: NativePast[] = [
      { nativeId: 'r1', kind: 'claude-code', cwd: '~/src/app', title: 'Remote one', titleSource: 'native', lastAt: at + 5_000 },
      { nativeId: 'r2', kind: 'claude-code', cwd: '~/src/app', title: 'Remote live', titleSource: 'first_message', lastAt: at + 3_000 },
      { nativeId: 'r3', kind: 'codex', cwd: '~/src/other', title: 'Remote codex', titleSource: 'native', lastAt: at + 1_000 },
    ];
    const asked: { machine: string; op: string; args: Record<string, unknown> }[] = [];
    let fail: Error | undefined;
    const pos = (n: NativePast) => ({ lastAt: n.lastAt, id: `${n.kind}:${n.nativeId}` });
    const afterPos = (a: { lastAt: number; id: string }, b: { lastAt: number; id: string }) => a.lastAt < b.lastAt || (a.lastAt === b.lastAt && a.id > b.id);
    const observed = (ref: string, nativeId: string, pane?: string) => ({ ref, kind: 'claude-code', startedAt: 1, where: { mux: pane ? 'herdr' : 'none' }, ...(pane ? { pane: { mux: 'herdr', server: 'default', id: pane } } : {}), nativeId, state: 'idle', input: 'none', bound: true });
    const entries: PlacementObserved[] = [observed('d_live', 'r2', 'w1:p1')];
    const box: ModuleManifest<undefined> = {
      id: 'box',
      kind: 'feature',
      setup: () => ({
        placement: {
          machines: () => [
            { name: 'box-a', self: false, state: 'ready', kinds: ['claude-code', 'codex'], defaultCwd: '~', features: ['query', 'past', 'past.info'], instances: [], observed: entries },
            { name: 'box-b', self: false, state: 'ready', kinds: ['claude-code'], features: ['query', 'models'], instances: [], observed: [] },
            { name: 'box-c', self: false, state: 'away', kinds: ['claude-code'], features: ['query', 'past'], instances: [], observed: [] },
          ],
          query: async (machine: string, op: string, args: Record<string, unknown>) => {
            asked.push({ machine, op, args });
            if (fail) throw fail;
            if (op === 'past.info.get') return remote.find((r) => r.nativeId === args.nativeId);
            const b = args.before as { lastAt: number; id: string } | undefined;
            const want = remote.filter((n) => (!b || afterPos(pos(n), b)) && (args.kind === undefined || n.kind === args.kind) && (args.cwd === undefined || n.cwd === args.cwd));
            const page = want.slice(0, args.limit as number);
            return { sessions: page, ...(want.length > page.length ? { next: pos(page.at(-1)!) } : {}) };
          },
        },
      }),
    };
    const cl = claudeDir();
    const dir = mkdtempSync(join(tmpdir(), 'aio-past-'));
    const w = await daemon({ dir, raw: raw(), script, moduleRegistry: new ModuleRegistry([...builtinModules.modules, box]), declares: { pastSessions: (q: Parameters<typeof claudePastSessions>[1]) => claudePastSessions(cl.dir, q) } as never });
    cl.put(join(dir, 'work'), 'n1', 'Here', at + 4_000);
    cl.put(join(dir, 'work'), 'n2', 'Here too', at + 2_000);
    const c = await w.client();
    const all = await c.sessionsPast();
    expect(errors(SessionsPastAnswer, all)).toEqual([]);
    expect(all.sessions.map((s) => `${s.machine}:${s.nativeId}`)).toEqual(['box-a:r1', 'local:n1', 'box-a:r2', 'local:n2', 'box-a:r3']);
    expect(all.sessions[0]).toEqual({ native: {}, machine: 'box-a', cwd: '~/src/app', kind: 'claude-code', nativeId: 'r1', title: 'Remote one', titleSource: 'native', lastAt: at + 5_000, hosting: 'unknown', running: false, chat: { status: 'not_readable', reason: 'not_running', message: 'earlier native session (not running; resume to open)' } });
    // live: a terminal process box-a observes holds r2.
    expect(all.sessions[2]!.native).toEqual({ live: { ref: 'd_live', pane: { mux: 'herdr', server: 'default', id: 'w1:p1' } } });
    expect(all.partial).toEqual([
      { machine: 'box-b', reason: 'not_yet', message: expect.stringContaining('older') },
      { machine: 'box-c', reason: 'away', message: expect.stringContaining('away') },
    ]);
    expect(asked.every((a) => a.machine === 'box-a' && a.op === 'past.list')).toBe(true);
    // Paged: page after page equals one big page.
    const paged: string[] = [];
    let before: string | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await c.sessionsPast({ limit: 2, ...(before ? { before } : {}) });
      paged.push(...page.sessions.map((s) => `${s.machine}:${s.nativeId}`));
      if (!page.next) break;
      before = page.next;
    }
    expect(paged).toEqual(['box-a:r1', 'local:n1', 'box-a:r2', 'local:n2', 'box-a:r3']);
    // The directory and kind as sent (box-a's `~`), only box-a asked.
    asked.length = 0;
    const there = await c.sessionsPast({ machine: 'box-a', cwd: '~/src/app', kind: 'claude-code' });
    expect(there.sessions.map((s) => s.nativeId)).toEqual(['r1', 'r2']);
    expect(there.partial).toBeUndefined();
    expect(asked.map((a) => a.args)).toEqual([{ cwd: '~/src/app', under: false, kind: 'claude-code', limit: 30 }]);
    // An incomplete scan can still confirm r2, but says nothing about the missing r1.
    const earlier = { machine: 'box-a', kind: 'claude-code', nativeId: 'r1' };
    expect((await c.sessionInfo(earlier)).running).toBe(false);
    entries.push({
      ref: 'd_retained', kind: 'claude-code', startedAt: 1, where: { mux: 'herdr' }, state: 'unknown',
      bound: false, chat: { status: 'not_readable', reason: 'stale', message: 'terminal observation is stale' },
    });
    const partial = await c.sessionsPast({ machine: 'box-a' });
    expect(partial.sessions[0]).not.toHaveProperty('running');
    expect(partial.sessions[0]!.native).not.toHaveProperty('live');
    expect(partial.sessions[1]).toMatchObject({ running: true, native: { live: { ref: 'd_live', pane: { id: 'w1:p1' } } } });
    const unknown = await c.sessionInfo(earlier);
    expect(unknown).not.toHaveProperty('running');
    expect(unknown.resolvedState).toMatchObject({ phase: 'unknown', reason: 'unconfirmed' });
    expect((await c.sessionInfo({ ...earlier, nativeId: 'r2' })).running).toBe(true);
    entries.pop();
    expect((await c.sessionsPast({ machine: 'box-b' })).partial).toEqual([{ machine: 'box-b', reason: 'not_yet', message: expect.any(String) }]);
    // Its executor went away while asked; another error is said as failed.
    fail = Object.assign(new Error('the machine is not connected'), { code: 'machine_away' });
    expect(await c.sessionsPast({ machine: 'box-a' })).toEqual({ sessions: [], partial: [{ machine: 'box-a', reason: 'away', message: expect.any(String) }] });
    fail = Object.assign(new Error('no answer within 10000 ms'), { code: 'timeout' });
    expect(await c.sessionsPast({ machine: 'box-a' })).toEqual({ sessions: [], partial: [{ machine: 'box-a', reason: 'failed', message: expect.stringContaining('no answer') }] });
    fail = undefined;
    // A display's plugin as its own principal: not_allowed everywhere, and no executor is asked (OV-8).
    let k!: KernelContext;
    const probe: ModuleManifest<undefined> = { id: 'probe', kind: 'feature', setup: (ctx) => ((k = ctx), {}) };
    const w2 = await daemon({ dir: mkdtempSync(join(tmpdir(), 'aio-past-')), raw: raw(), script, moduleRegistry: new ModuleRegistry([...builtinModules.modules, box, probe]) });
    asked.length = 0;
    const plugin = await k.sessions.past({}, DISPLAY);
    expect(plugin).toEqual({
      ok: true,
      value: {
        sessions: [],
        partial: [
          { machine: 'local', reason: 'not_allowed', message: expect.any(String) },
          { machine: 'box-a', reason: 'not_allowed', message: expect.any(String) },
          { machine: 'box-b', reason: 'not_allowed', message: expect.any(String) },
          { machine: 'box-c', reason: 'not_allowed', message: expect.any(String) },
        ],
      },
    });
    expect(asked).toEqual([]);
    expect(JSON.stringify(plugin)).not.toMatch(/Remote/);
    // The owner's call through the same seam does ask; nothing of the titles lands in the log or the index.
    expect(await k.sessions.past({ machine: 'box-a' }, OWNER)).toMatchObject({ ok: true, value: { sessions: [{ title: 'Remote one' }, { title: 'Remote live' }, { title: 'Remote codex' }] } });
    expect(asked.length).toBeGreaterThan(0);
    expect(JSON.stringify(w2.gw.hub.log.sessions().flatMap((key: string) => w2.gw.hub.log.read(key, 0)))).not.toMatch(/Remote/);
    expect(JSON.stringify(w2.gw.sessions())).not.toMatch(/Remote/);
  });

  it('a hosted session\'s native ids are left out on every machine (one that moved from it too); an agent whose directory there is not known lists none of that machine (failed); an executor that only gives empty pages is asked a bounded number of times (failed) #PL-10', async () => {
    const at = Date.now() - 600_000;
    const remote: NativePast[] = [
      { nativeId: 'r1', kind: 'claude-code', cwd: '~/a', title: 'Ran here, then moved', lastAt: at + 3_000 },
      { nativeId: 'r2', kind: 'claude-code', cwd: '~/a', title: 'Never hosted', lastAt: at + 2_000 },
    ];
    const asked: string[] = [];
    let empties = 0;
    const box: ModuleManifest<undefined> = {
      id: 'box',
      kind: 'feature',
      setup: () => ({
        placement: {
          machines: () => [
            { name: 'box-a', self: false, state: 'ready', kinds: ['claude-code'], features: ['query', 'past'], instances: [], observed: [] },
            { name: 'box-b', self: false, state: 'ready', kinds: ['claude-code'], features: ['query', 'past'], instances: [], observed: [] },
          ],
          query: async (machine: string) => {
            asked.push(machine);
            // box-b: never anything, always more.
            if (machine === 'box-b') return { sessions: [], next: { lastAt: at, id: `claude-code:e${String(++empties).padStart(6, '0')}` } };
            return { sessions: remote };
          },
        },
      }),
    };
    const dir = mkdtempSync(join(tmpdir(), 'aio-past-'));
    // The agent's harness runs on box-a, its directory there not known (nor box-a's default).
    const w = await daemon({ dir, raw: raw(), script, moduleRegistry: new ModuleRegistry([...builtinModules.modules, box]), declares: { placeOf: () => ({ machine: 'box-a', kind: 'claude-code' }) } as never });
    const ev = (key: string, ts: number, body: SessionEvent['body']) => w.gw.hub.append(key, { ts, level: 'detail', audience: 'status', durability: 'durable', body });
    // A session that ran on box-a (bound to its r1), then moved to box-b.
    ev('moved', at, { t: 'session.placed', agent: 'coder', machine: 'box-b', kind: 'claude-code', instance: 'cc' });
    ev('moved', at + 1, { t: 'session.bound', nativeId: 'm_boxa/r1' });
    const c = await w.client();
    const all = await c.sessionsPast({ machine: 'box-a' });
    // r1 is the hosted one's only (listed as hosted: it would open on box-a now, as this harness places it).
    expect(all.sessions.map((x) => x.hosted?.sessionKey ?? x.nativeId)).toEqual(['r2', 'moved']);
    expect(JSON.stringify(all)).not.toContain('Ran here');
    const both = await c.sessionsPast();
    expect(both.sessions.map((x) => x.hosted?.sessionKey ?? `${x.machine}:${x.nativeId}`)).toEqual(['box-a:r2', 'moved']);
    expect(both.partial).toEqual([{ machine: 'box-b', reason: 'failed', message: expect.stringContaining('times for one page') }]);
    expect(asked.filter((m) => m === 'box-b')).toHaveLength(PAST_REMOTE_BUDGET.asks);
    // The agent's machine, with no directory known: not all of it, said.
    asked.length = 0;
    const agent = await c.sessionsPast({ agent: 'coder' });
    expect(agent.partial).toEqual([{ machine: 'box-a', reason: 'failed', message: expect.stringContaining('directory there is not known') }]);
    expect(asked).toEqual([]);
    expect(agent.sessions.every((x) => x.hosted)).toBe(true);
  });

  it('aio sessions --past prints one line each and how to page on; --json the answer as is; a refused value exits 65 #PL-10', async () => {
    const cl = claudeDir();
    const { w, work } = await world({ past: (q) => claudePastSessions(cl.dir, q) });
    cl.put(work, 'n1', 'Refactor the parser', Date.now() - 86_400_000 * 40);
    const c = await w.client();
    await c.input('s1', 'Fix the README');
    await settled(w, 's1');
    const sock = ['--socket', w.config.socketPath];
    const one = await cli(['sessions', ...sock, '--past', '--limit', '1']);
    expect(one.code, one.err).toBe(0);
    const lines = one.out.trimEnd().split('\n');
    expect(lines[0]).toMatch(/^ {2}# {2}when +agent +kind +where +title +state$/);
    expect(lines[1]).toMatch(/^ {2}1 {2}today \d\d:\d\d +coder +claude-code +local:\S+ +Fix the README +idle \(hosted s1\)$/);
    expect(lines[2]).toMatch(/^ {2}\(more: aio sessions --past --limit 1 --before c_\S+\)$/);
    const before = /--before (c_\S+)\)/.exec(lines[2]!)![1]!;
    const two = await cli(['sessions', ...sock, '--past', '--limit', '1', '--before', before]);
    expect(two.out).toMatch(/claude-code +local:\S+ +Refactor the parser +not hosted\n$/);
    const json = await cli(['sessions', ...sock, '--past', '--json', '--cwd', work]);
    expect(JSON.parse(json.out)).toEqual(await c.sessionsPast({ cwd: work }));
    const bad = await cli(['sessions', ...sock, '--past', '--on', 'nowhere']);
    expect(bad.code).toBe(65);
    expect(bad.err).toMatch(/^machine_unknown: no machine nowhere here/);
  });

  it('chat /past: an owner in a one-to-one chat gets the list and how to page on; in a group, or for anyone else, one line saying where it works #PL-10', async () => {
    const cl = claudeDir();
    const { w, work } = await world({ past: (q) => claudePastSessions(cl.dir, q) });
    for (let i = 0; i < 12; i++) cl.put(work, `n${i}`, `native ${i}`, Date.now() - (i + 1) * 60_000);
    const replies = () => w.chat.sent.map((s) => s.edits.at(-1)?.text ?? s.msg.text ?? '');
    await w.chat.inject({ sender: alice, text: '/past' });
    const first = await until(() => replies().find((t) => t.startsWith('Earlier sessions')));
    expect(first.split('\n')[0]).toBe('Earlier sessions, newest first:');
    expect(first.split('\n')[1]).toMatch(/^1\. today \d\d:\d\d · native 0 · local \S+ · claude-code \(not hosted\)$/);
    const more = /^Earlier: \/past --before (c_\S+)$/m.exec(first)!;
    expect(first.split('\n').filter((l) => /^\d+\. /.test(l))).toHaveLength(10);
    await w.chat.inject({ sender: alice, text: `/past --before ${more[1]}` });
    const second = await until(() => replies().find((t) => t.startsWith('Earlier sessions (continued)')));
    expect(second.split('\n').filter((l) => /^\d+\. /.test(l))).toHaveLength(2);
    await w.chat.inject({ sender: alice, text: '/past --on' });
    await until(() => replies().some((t) => t === 'Usage: --on needs a value'));
    await w.chat.inject({ sender: alice, conversation: { id: 'g1', kind: 'group' }, text: '/past' });
    await until(() => replies().some((t) => t.startsWith('/past works for an owner in a one-to-one chat')));
    expect(pastQuery('--cwd ~/a --under --agent @coder --kind codex')).toEqual({ limit: 10, cwd: '~/a', under: true, agent: 'coder', kind: 'codex' });
    expect(pastQuery('--under')).toBe('--under goes with --cwd');
  });

  it('omits placement.running and past running on untrusted behind executors (observeTrusted === false) instead of claiming running: false #SI-7 #PL-10', async () => {
    const at = Date.now() - 600_000;
    const remote: NativePast[] = [
      { nativeId: 'r-unmatched', kind: 'claude-code', cwd: '~/a', title: 'Unmatched on untrusted', lastAt: at + 2_000 },
    ];
    const box: ModuleManifest<undefined> = {
      id: 'box-untrusted',
      kind: 'feature',
      setup: (k) => ({
        start: () => {
          k.agents.provide?.('obs', {
            id: 'obs',
            probe: async () => ({ version: '1.0', caps: { steer: 'none', interrupt: true, approvals: true, questions: true, tokenDeltas: false, cancelQueued: false, injectWithoutTurn: false, resume: false, switchModelMidSession: false } }),
            open: async () => { throw new Error('away'); },
            placeOf: (sk) => ({ machine: 'box-old', machineId: 'm_old', target: 'observe', kind: 'claude-code', cwd: '~/a', ...(sk ? {} : {}) }),
          });
        },
        placement: {
          machines: () => [
            {
              name: 'box-old',
              machineId: 'm_old',
              self: false,
              state: 'ready',
              kinds: ['claude-code'],
              features: ['query', 'past'],
              instances: [],
              observed: [],
              version: '0.1.0',
              versionRelation: 'behind',
              observeTrusted: false,
              observeWarning: "this machine's sessions are not known exactly: update its executor",
            },
          ],
          query: async () => ({ sessions: remote }),
        },
      }),
    };
    const dir = mkdtempSync(join(tmpdir(), 'aio-past-untrusted-'));
    const w = await daemon({ dir, raw: raw(), script, moduleRegistry: new ModuleRegistry([...builtinModules.modules, box]) });
    // Adopted observed session not present in m.observed on an untrusted executor omits running.
    const obsKey = 'obs:m_old/nat-missing';
    w.gw.hub.append(obsKey, {
      ts: at,
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      body: { t: 'session.bound', nativeId: 'm_old/nat-missing', observe: { input: 'none', answers: 'none', interrupt: 'none', fidelity: 'transcript' } },
    });
    const placement = w.gw.placement(obsKey);
    expect(placement.startedBy).toBe('person');
    expect('running' in placement).toBe(false);

    // sessions.past omits running on unmatched native entries from an untrusted executor.
    const c = await w.client();
    const past = await c.sessionsPast({ machine: 'box-old' });
    const entry = past.sessions.find((s) => s.nativeId === 'r-unmatched')!;
    expect(entry).toBeDefined();
    expect('running' in entry).toBe(false);
  });
});
