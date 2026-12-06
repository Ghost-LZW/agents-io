import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { HarnessEvent } from '@agents-io/protocol';
import { MemorySessionLog, type SessionLog } from '@agents-io/session';
import { SessionIndex, type IndexSources } from '../src/session-index.js';

/*
 * The session index (feature `session.placement`, INVARIANTS PL-6): folded from each durable event
 * as it is appended, built at open from the logs plus the tables, never deleted by trimming.
 */

/** A small deterministic generator (the same sequence every run). */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const ev = (ts: number, body: HarnessEvent['body']): HarnessEvent => ({ ts, level: 'detail', audience: 'status', durability: 'durable', body });

/** One random event of those the index folds, or one it does not. */
function randomEvent(r: () => number, ts: number): { harness: string; e: HarnessEvent } {
  const pick = <T>(xs: T[]): T => xs[Math.floor(r() * xs.length)]!;
  const harness = pick(['cc', 'cx']);
  const id = `n${Math.floor(r() * 5)}`;
  const body: HarnessEvent['body'] = pick<HarnessEvent['body']>([
    { t: 'session.placed', agent: pick(['a', 'b']), machine: pick(['local', 'box-a']), ...(r() < 0.5 ? { machineId: 'm_x' } : {}), cwd: pick(['~/a', '~/b']), kind: pick(['claude-code', 'codex']), instance: harness },
    { t: 'session.bound', nativeId: id },
    { t: 'session.bound', nativeId: id, observe: { input: 'none', answers: 'none', interrupt: 'none', fidelity: 'transcript', ...(r() < 0.5 ? { pane: { mux: 'herdr', id: 'w1:p1' } } : {}) } },
    { t: 'session.ready', ...(r() < 0.7 ? { model: pick(['m1', 'm2']) } : {}) },
    { t: 'turn.started', turnId: `t${ts}`, inputIds: [], replyRoute: null, ...(r() < 0.7 ? { run: { model: pick(['m3', 'm4']) } } : {}) },
    { t: 'model.fallback', from: 'm1', to: pick(['m5', 'm6']), trigger: 'x' },
    { t: 'permission.mode', mode: 'default', previous: 'default', model: pick(['m7', 'm8']), trigger: 'x' },
    { t: 'topic.changed', conversation: 'c', to: 'tp_1', reason: 'new' },
    { t: 'notice', code: 'other', message: 'y' },
    { t: 'session.archived', archived: r() < 0.6, by: 'x' },
    { t: 'session.titled', title: r() < 0.6 ? pick(['Alpha', 'Beta']) : null, ...(r() < 0.6 ? { titleSource: 'explicit' } : {}), by: 'x' },
    {
      t: 'session.started',
      machine: pick(['local', 'box-a']),
      kind: pick(['claude-code', 'codex']),
      instance: harness,
      hosting: pick(['headless', 'pane', 'terminal'] as const),
      adopted: r() < 0.3,
      ...(r() < 0.6 ? { version: pick(['1.0.0', '2.0.0']), versionFrom: pick(['reported', 'probe'] as const) } : {}),
      ...(r() < 0.7 ? { model: pick(['m1', 'm2']), modelFrom: pick(['reported', 'asked'] as const) } : {}),
      ...(r() < 0.5 ? { effort: pick(['low', 'high']), effortFrom: 'asked' as const } : {}),
      ...(r() < 0.5 ? { permissionMode: pick(['default', 'plan']) } : {}),
    },
    { t: 'launch.material', state: pick(['applied', 'skipped'] as const), source: 'file', ...(r() < 0.5 ? { rev: pick(['r1', 'r2']), ignored: ['plugins'] } : { reason: 'file' }) },
    { t: 'input.admitted', inputId: `i${ts}`, disposition: pick(['new_turn', 'queued', 'observe_only']), ...(r() < 0.7 ? { input: { inputId: `i${ts}`, origin: { kind: 'human', principal: null, evidence: 'device_only', via: 'x', adapter: 'x' }, content: [{ type: 'text', text: 'x' }], replyRoute: null } } : {}) },
  ] as HarnessEvent['body'][]);
  return { harness, e: ev(ts, body) };
}

function sources(log: SessionLog, tables: IndexSources['tables'] = () => ({})): IndexSources {
  return {
    heads: () => new Map(log.sessions().map((k) => [k, log.head(k)])),
    read: (k, from) => log.read(k, from),
    tableSessions: () => [],
    tables,
  };
}

describe('session index', () => {
  it('folded as events are appended, it is what a build from the log gives, after random sequences of events #PL-6', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const r = rng(seed);
      const log = new MemorySessionLog();
      const live = new SessionIndex(new DatabaseSync(':memory:'), sources(log));
      const n = 1 + Math.floor(r() * 30);
      for (let i = 0; i < n; i++) {
        const key = r() < 0.5 ? 's1' : 's2';
        const { harness, e } = randomEvent(r, 1000 + i);
        live.fold(log.append(key, { ...e, harness }));
      }
      const built = new SessionIndex(new DatabaseSync(':memory:'), sources(log));
      for (const key of log.sessions()) {
        const a = live.get(key)!;
        const b = built.get(key)!;
        // A build marks a session that ran as placed (its first open is past); otherwise the same row.
        expect({ ...a, placed: true }).toEqual({ ...b, placed: true });
        expect(b.seq).toBe(log.head(key));
      }
    }
  });

  it('keeps what the latest launch got from the launch material (a rev, names, why it was skipped; never the text): the latest wins, a build gives the same, a table from before the column gets it added, empty #PL-6 #PL-12', () => {
    const log = new MemorySessionLog();
    const db = new DatabaseSync(':memory:');
    const live = new SessionIndex(db, sources(log));
    live.fold(log.append('s', { ...ev(1000, { t: 'launch.material', state: 'applied', source: 'file', rev: 'sha256:0123456789abcdef', bytes: 12, ignored: ['plugins'] }), harness: 'cc' }));
    expect(live.get('s')!.launch).toEqual({ state: 'applied', rev: 'sha256:0123456789abcdef', ignored: ['plugins'], at: 1000 });
    live.fold(log.append('s', { ...ev(2000, { t: 'launch.material', state: 'skipped', source: 'file', reason: 'file', message: 'the launch material file cannot be read (ENOENT)' }), harness: 'cc' }));
    expect(live.get('s')!.launch).toEqual({ state: 'skipped', reason: 'file', at: 2000 });
    expect(new SessionIndex(new DatabaseSync(':memory:'), sources(log)).get('s')!.launch).toEqual({ state: 'skipped', reason: 'file', at: 2000 });
    db.exec('ALTER TABLE session_index DROP COLUMN launch_json');
    const reopened = new SessionIndex(db, sources(log));
    expect(reopened.get('s')!.launch).toBeUndefined();
    reopened.fold(log.append('s', { ...ev(3000, { t: 'launch.material', state: 'applied', source: 'command', rev: 'r3' }), harness: 'cc' }));
    expect(reopened.get('s')!.launch).toEqual({ state: 'applied', rev: 'r3', at: 3000 });
  });

  it('a session from before the index gets the directory the launch and pin tables say where its log says nothing; what is set for it is not copied #PL-6', () => {
    const log = new MemorySessionLog();
    log.append('old', { ...ev(1, { t: 'session.state', state: 'idle' }), harness: 'cc' });
    log.append('placed', { ...ev(2, { t: 'session.placed', machine: 'local', cwd: '~/first' }), harness: 'cc' });
    const idx = new SessionIndex(new DatabaseSync(':memory:'), sources(log, () => ({ cwd: '~/repo' })));
    expect(idx.get('old')).toMatchObject({ cwd: '~/repo', placed: true });
    expect(idx.get('placed')).toMatchObject({ cwd: '~/first', placed: true });
  });

  it('a turn planning another model than the turn before (a /model the harness does not report again) is what runs; the same plan keeps the report; a report after it wins #PL-1', () => {
    const log = new MemorySessionLog();
    const idx = new SessionIndex(new DatabaseSync(':memory:'), sources(log));
    const add = (body: HarnessEvent['body'], harness = 'cc') => idx.fold(log.append('s', { ...ev(1, body), harness }));
    const turn = (model?: string, harness = 'cc') => add({ t: 'turn.started', turnId: 't', inputIds: [], replyRoute: null, ...(model ? { run: { harness, model, profile: 'p' } } : {}) }, harness);
    turn('sonnet');
    add({ t: 'session.ready', model: 'claude-sonnet-x' });
    expect(idx.get('s')!.modelId).toBe('claude-sonnet-x');
    turn('sonnet');
    expect(idx.get('s')!.modelId).toBe('claude-sonnet-x');
    turn('opus');
    expect(idx.get('s')).toMatchObject({ modelId: 'opus', modelHarness: 'cc' });
    add({ t: 'permission.mode', mode: 'default', previous: 'default', model: 'claude-opus-x', trigger: 'turn_start' });
    expect(idx.get('s')!.modelId).toBe('claude-opus-x');
    // A turn the harness's own terminal started plans nothing: the report stays.
    turn(undefined);
    expect(idx.get('s')!.modelId).toBe('claude-opus-x');
    // Another instance: what the first reported is not this one's.
    turn('gpt-y', 'cx');
    expect(idx.get('s')).toMatchObject({ modelId: 'gpt-y', modelHarness: 'cx' });
  });

  it('an observed (hand-opened) session never takes a planned model from turn.started; a pane-hosted session keeps plan-until-report; stale observed rows with a planned model heal on open #PL-1 #PL-6', () => {
    const db = new DatabaseSync(':memory:');
    const log = new MemorySessionLog();
    const idx = new SessionIndex(db, sources(log));
    const add = (key: string, body: HarnessEvent['body'], harness = 'observe') => idx.fold(log.append(key, { ...ev(1, body), harness }));
    const obsDecl = { input: 'none' as const, answers: 'none' as const, interrupt: 'none' as const, fidelity: 'transcript' as const };
    const paneDecl = { ...obsDecl, input: 'pane' as const, origin: 'pane' as const };

    // Hand-opened observed session: turn.started with a planned model before or after a report is ignored.
    add('obs-cx', { t: 'session.bound', nativeId: 'm/cx1', observe: obsDecl });
    add('obs-cx', { t: 'turn.started', turnId: 'o:t1', inputIds: [], replyRoute: null, initiator: 'harness', run: { harness: 'default-h', model: 'default-planned', profile: 'restricted' } });
    expect(idx.get('obs-cx')!.modelId).toBeUndefined();
    add('obs-cx', { t: 'session.ready', nativeId: 'm/cx1', model: 'codex-actual-1' });
    expect(idx.get('obs-cx')).toMatchObject({ modelId: 'codex-actual-1', modelHarness: 'observe' });
    // A subsequent turn carrying another plan never overwrites the reported model.
    add('obs-cx', { t: 'turn.started', turnId: 'o:t2', inputIds: [], replyRoute: null, initiator: 'harness', run: { harness: 'default-h', model: 'other-planned', profile: 'restricted' } });
    expect(idx.get('obs-cx')).toMatchObject({ modelId: 'codex-actual-1', modelHarness: 'observe' });
    // A later report wins.
    add('obs-cx', { t: 'session.ready', nativeId: 'm/cx1', model: 'codex-actual-2' });
    expect(idx.get('obs-cx')).toMatchObject({ modelId: 'codex-actual-2', modelHarness: 'observe' });

    // Pane-hosted session started by agents-io (`origin: 'pane'`) keeps plan-until-report.
    add('pane-cc', { t: 'session.bound', nativeId: 'm/cc1', observe: paneDecl }, '@local/cc');
    add('pane-cc', { t: 'turn.started', turnId: 't1', inputIds: [], replyRoute: null, initiator: 'host', run: { harness: '@local/cc', model: 'pane-planned', profile: 'default' } }, '@local/cc');
    expect(idx.get('pane-cc')).toMatchObject({ modelId: 'pane-planned', modelHarness: '@local/cc' });
    add('pane-cc', { t: 'session.ready', nativeId: 'm/cc1', model: 'pane-actual' }, '@local/cc');
    expect(idx.get('pane-cc')).toMatchObject({ modelId: 'pane-actual', modelHarness: '@local/cc' });

    // Healing existing wrong rows on open (written before this fix: observed row with model_planned set).
    // 1. Observed row with no real report in its log: planned value is cleared.
    add('stale-none', { t: 'session.bound', nativeId: 'm/s1', observe: obsDecl });
    add('stale-none', { t: 'turn.started', turnId: 'o:t1', inputIds: [], replyRoute: null, initiator: 'harness', run: { harness: 'default-h', model: 'default-planned', profile: 'restricted' } });
    db.prepare('UPDATE session_index SET model_id = ?, model_harness = ?, model_planned = ? WHERE session_key = ?').run('default-planned', 'observe', 'default-planned', 'stale-none');
    // 2. Observed row whose log has a real report followed by a planned turn: healed to the real report.
    add('stale-reported', { t: 'session.bound', nativeId: 'm/s2', observe: obsDecl });
    add('stale-reported', { t: 'permission.mode', mode: 'default', previous: '', model: 'claude-actual-1', trigger: 'terminal' });
    add('stale-reported', { t: 'turn.started', turnId: 'o:t2', inputIds: [], replyRoute: null, initiator: 'harness', run: { harness: 'default-h', model: 'default-planned', profile: 'restricted' } });
    db.prepare('UPDATE session_index SET model_id = ?, model_harness = ?, model_planned = ? WHERE session_key = ?').run('default-planned', 'observe', 'default-planned', 'stale-reported');
    // 3. Observed row whose log was trimmed (no report left): poisoned planned value is not kept by KEPT_GROUPS.
    const trimmed = new MemorySessionLog({ retain: 2 });
    const tdb = new DatabaseSync(':memory:');
    const tidx = new SessionIndex(tdb, sources(trimmed));
    tidx.fold(trimmed.append('t-poison', { ...ev(1, { t: 'session.bound', nativeId: 'm/t1', observe: obsDecl }), harness: 'observe' }));
    for (let i = 0; i < 4; i++) tidx.fold(trimmed.append('t-poison', { ...ev(2 + i, { t: 'notice', code: 'other', message: 'y' }), harness: 'observe' }));
    tdb.prepare('UPDATE session_index SET model_id = ?, model_harness = ?, model_planned = ? WHERE session_key = ?').run('default-planned', 'observe', 'default-planned', 't-poison');
    // 4. Observed row whose log was trimmed after a real report overwrote the plan: real report stays, plan clears.
    tidx.fold(trimmed.append('t-real', { ...ev(1, { t: 'session.bound', nativeId: 'm/t2', observe: obsDecl }), harness: 'observe' }));
    for (let i = 0; i < 4; i++) tidx.fold(trimmed.append('t-real', { ...ev(2 + i, { t: 'notice', code: 'other', message: 'y' }), harness: 'observe' }));
    tdb.prepare('UPDATE session_index SET model_id = ?, model_harness = ?, model_planned = ? WHERE session_key = ?').run('claude-trimmed-real', 'observe', 'default-planned', 't-real');

    const healed = new SessionIndex(db, sources(log));
    expect(healed.get('stale-none')!.modelId).toBeUndefined();
    expect(healed.get('stale-reported')).toMatchObject({ modelId: 'claude-actual-1', modelHarness: 'observe' });
    expect(healed.get('pane-cc')).toMatchObject({ modelId: 'pane-actual', modelHarness: '@local/cc' });
    expect((db.prepare('SELECT model_planned FROM session_index WHERE session_key = ?').get('stale-none') as { model_planned: string | null }).model_planned).toBeNull();
    expect((db.prepare('SELECT model_planned FROM session_index WHERE session_key = ?').get('stale-reported') as { model_planned: string | null }).model_planned).toBeNull();

    const healedTrimmed = new SessionIndex(tdb, sources(trimmed));
    expect(healedTrimmed.get('t-poison')!.modelId).toBeUndefined();
    expect(healedTrimmed.get('t-real')).toMatchObject({ modelId: 'claude-trimmed-real', modelHarness: 'observe' });
    expect((tdb.prepare('SELECT model_planned FROM session_index WHERE session_key = ?').get('t-poison') as { model_planned: string | null }).model_planned).toBeNull();
    expect((tdb.prepare('SELECT model_planned FROM session_index WHERE session_key = ?').get('t-real') as { model_planned: string | null }).model_planned).toBeNull();
  });

  it('a fold that fails marks its row dirty: a later event moving its seq on does not hide the missed one, the next open builds the row again from its log #PL-6', () => {
    const db = new DatabaseSync(':memory:');
    const log = new MemorySessionLog();
    const idx = new SessionIndex(db, sources(log));
    idx.fold(log.append('s', { ...ev(1, { t: 'session.placed', machine: 'local', cwd: '~/a' }), harness: 'cc' }));
    const bound = log.append('s', { ...ev(2, { t: 'session.bound', nativeId: 'n1', observe: { input: 'none', answers: 'none', interrupt: 'none', fidelity: 'transcript', pane: { mux: 'herdr', id: 'w1:p1' } } }), harness: 'obs' });
    // The fold of the bound event fails half way (its statement throws), as a broken write would.
    const update = (idx as unknown as { update: (...a: unknown[]) => void }).update;
    (idx as unknown as { update: unknown }).update = () => {
      throw new Error('disk I/O error');
    };
    expect(() => idx.fold(bound)).toThrow('disk I/O error');
    (idx as unknown as { update: unknown }).update = update;
    idx.fold(log.append('s', { ...ev(3, { t: 'notice', code: 'other', message: 'y' }), harness: 'obs' }));
    expect(idx.get('s')!.observe).toBeUndefined();
    expect(idx.get('s')!.seq).toBe(3);
    const warned: string[] = [];
    const again = new SessionIndex(db, { ...sources(log), warn: (k, m) => warned.push(`${k}: ${m}`) });
    expect(again.get('s')).toMatchObject({ cwd: '~/a', observeNative: 'n1', pane: { mux: 'herdr', id: 'w1:p1' }, natives: { obs: 'n1' }, seq: 3, placed: true });
    expect(warned).toEqual([]);
  });

  it('trimming a log never removes its row: what only the trimmed part said stays; opening again only catches up, or builds missing and dirty rows #PL-6', () => {
    const db = new DatabaseSync(':memory:');
    const log = new MemorySessionLog({ retain: 3 });
    const idx = new SessionIndex(db, sources(log));
    idx.fold(log.append('s', { ...ev(10, { t: 'session.placed', machine: 'local', cwd: '~/a' }), harness: 'cc' }));
    idx.fold(log.append('s', { ...ev(11, { t: 'session.bound', nativeId: 'n1' }), harness: 'cc' }));
    for (let i = 0; i < 10; i++) idx.fold(log.append('s', { ...ev(20 + i, { t: 'notice', code: 'other', message: 'y' }), harness: 'cc' }));
    expect(log.floor('s')).toBeGreaterThan(2);
    const again = new SessionIndex(db, sources(log));
    expect(again.get('s')).toMatchObject({ cwd: '~/a', natives: { cc: 'n1' }, seq: 12, placed: true });
    // Events appended while it was not listening are caught up from where the row stopped.
    log.append('s', { ...ev(40, { t: 'session.ready', model: 'm9' }), harness: 'cc' });
    const third = new SessionIndex(db, sources(log));
    expect(third.get('s')!.modelId).toBe('m9');

    // Dirty-row rebuild after log trim preserves original origin and cumulative counts (#SI-3 #PL-6).
    const db2 = new DatabaseSync(':memory:');
    const log2 = new MemorySessionLog({ retain: 4 });
    const idx2 = new SessionIndex(db2, sources(log2));
    idx2.fold(log2.append('t', { ...ev(100, { t: 'session.started', machine: 'local', kind: 'claude-code', hosting: 'headless', model: 'first-model', version: '1.0.0' }), harness: 'cc' }));
    idx2.fold(log2.append('t', { ...ev(101, { t: 'turn.started', turnId: 't1', inputIds: [], replyRoute: null }), harness: 'cc' }));
    idx2.fold(log2.append('t', { ...ev(102, { t: 'notice', code: 'other', message: 'pad1' }), harness: 'cc' }));
    idx2.fold(log2.append('t', { ...ev(103, { t: 'notice', code: 'other', message: 'pad2' }), harness: 'cc' }));
    idx2.fold(log2.append('t', { ...ev(104, { t: 'session.started', machine: 'local', kind: 'claude-code', hosting: 'headless', model: 'second-model', version: '2.0.0', restart: true }), harness: 'cc' }));
    idx2.fold(log2.append('t', { ...ev(105, { t: 'turn.started', turnId: 't2', inputIds: [], replyRoute: null }), harness: 'cc' }));
    expect(log2.floor('t')).toBeGreaterThanOrEqual(2);
    db2.prepare('UPDATE session_index SET dirty = 1 WHERE session_key = ?').run('t');
    const rebuilt2 = new SessionIndex(db2, sources(log2));
    expect(rebuilt2.get('t')?.origin?.model).toBe('first-model');
    expect(rebuilt2.get('t')?.start?.model).toBe('second-model');
    expect(rebuilt2.get('t')?.counts?.turns).toBe(2);
    expect(rebuilt2.get('t')?.lastAt).toBe(105);
    expect(third.get('s')).toMatchObject({ modelId: 'm9', modelHarness: 'cc', seq: 13 });
    // A dirty row of a trimmed log: built again from what is left, keeping what only the row still knows.
    db.prepare('UPDATE session_index SET dirty = 1').run();
    const fourth = new SessionIndex(db, sources(log));
    expect(fourth.get('s')).toMatchObject({ cwd: '~/a', natives: { cc: 'n1' }, modelId: 'm9', seq: 13, placed: true });
  });

  it('keeps what a listing of earlier sessions reads: when a session began and last changed, what session.placed said, the first line of its first input; pages newest first; a table from before these columns gets them from the logs #PL-6 #PL-10', () => {
    const db = new DatabaseSync(':memory:');
    const log = new MemorySessionLog();
    const idx = new SessionIndex(db, sources(log));
    const input = (text: string, disposition: 'new_turn' | 'observe_only' = 'new_turn') =>
      ({ t: 'input.admitted', inputId: `i${text.length}`, disposition, input: { inputId: 'i', origin: { kind: 'human', principal: null, evidence: 'device_only', via: 'x', adapter: 'x' }, content: [{ type: 'text', text }], replyRoute: null } }) as HarnessEvent['body'];
    const add = (key: string, ts: number, body: HarnessEvent['body']) => idx.fold(log.append(key, { ...ev(ts, body), harness: 'cc' }));
    add('a', 100, { t: 'session.placed', agent: 'coder', machine: 'local', cwd: '~/a', kind: 'claude-code', instance: 'cc', title: 'Fix the README' });
    add('a', 110, input('context only', 'observe_only'));
    add('a', 120, input('\n  Make it   shorter\nsecond line'));
    add('a', 130, input('a later one'));
    add('b', 50, input('x'.repeat(200)));
    add('c', 300, { t: 'notice', code: 'other', message: 'y' });
    expect(idx.get('a')).toMatchObject({ agent: 'coder', machine: 'local', kind: 'claude-code', title: 'Fix the README', firstLine: 'Make it shorter', createdAt: 100, lastAt: 130 });
    expect(idx.get('b')!.firstLine).toHaveLength(80);
    expect(idx.page(undefined, 10)).toEqual(['c', 'a', 'b']);
    expect(idx.page({ lastAt: 130, sessionKey: 'a' }, 10)).toEqual(['b']);
    expect(idx.page(undefined, 1)).toEqual(['c']);
    add('b', 300, { t: 'notice', code: 'other', message: 'y' });
    // The same time: by key.
    expect(idx.page(undefined, 10)).toEqual(['b', 'c', 'a']);
    expect(idx.page({ lastAt: 300, sessionKey: 'b' }, 10)).toEqual(['c', 'a']);
    // A build from the log gives the same.
    const built = new SessionIndex(new DatabaseSync(':memory:'), sources(log));
    for (const k of ['a', 'b', 'c']) expect({ ...built.get(k), placed: true }).toEqual({ ...idx.get(k), placed: true });
    // A database from before the columns: they are added and filled from the logs, and rows behind are caught up.
    db.exec('DROP INDEX session_index_listing; ALTER TABLE session_index DROP COLUMN bound_json; ALTER TABLE session_index DROP COLUMN agent; ALTER TABLE session_index DROP COLUMN machine; ALTER TABLE session_index DROP COLUMN kind; ALTER TABLE session_index DROP COLUMN title; ALTER TABLE session_index DROP COLUMN first_line; ALTER TABLE session_index DROP COLUMN created_at; ALTER TABLE session_index DROP COLUMN last_at; ALTER TABLE session_index DROP COLUMN listed_seq');
    log.append('a', { ...ev(400, { t: 'notice', code: 'other', message: 'y' }), harness: 'cc' });
    const again = new SessionIndex(db, sources(log));
    expect(again.get('a')).toMatchObject({ agent: 'coder', title: 'Fix the README', firstLine: 'Make it shorter', createdAt: 100, lastAt: 400, seq: 5 });
    expect(again.page(undefined, 10)).toEqual(['a', 'b', 'c']);
    expect(again.natives()).toEqual([]);
    // After a rollback an older daemon folds on without these columns (the row's seq moves, they do not): the next open catches them up.
    const e = log.append('c', { ...ev(500, input('late')), harness: 'cc' });
    db.prepare('UPDATE session_index SET seq = ? WHERE session_key = ?').run(e.seq, 'c');
    const fifth = new SessionIndex(db, sources(log));
    expect(fifth.get('c')).toMatchObject({ firstLine: 'late', createdAt: 300, lastAt: 500 });
    expect(fifth.page(undefined, 1)).toEqual(['c']);
  });

  it('keeps whether a session is archived: session.archived sets it (since the first of a run) and moves no time, an input it admitted (not observe_only, not a retry with no input) clears it; a build gives the same; a dirty row of a trimmed log keeps it; a table from before the columns starts unarchived; a row an older daemon moved on is caught up #PL-6 #PL-11', () => {
    const db = new DatabaseSync(':memory:');
    const log = new MemorySessionLog({ retain: 3 });
    const idx = new SessionIndex(db, sources(log));
    const add = (key: string, ts: number, body: HarnessEvent['body']) => idx.fold(log.append(key, { ...ev(ts, body), harness: 'cc' }));
    const admitted = (disposition: 'new_turn' | 'queued' | 'steer' | 'observe_only') =>
      ({ t: 'input.admitted', inputId: `i_${disposition}`, disposition, input: { inputId: `i_${disposition}`, origin: { kind: 'human', principal: null, evidence: 'device_only', via: 'x', adapter: 'x' }, content: [{ type: 'text', text: 'x' }], replyRoute: null } }) as HarnessEvent['body'];
    const lastAt = () => idx.get('s')!.lastAt;
    add('s', 100, { t: 'session.placed', machine: 'local', cwd: '~/a' });
    expect(idx.get('s')!.archivedAt).toBeUndefined();
    add('s', 110, { t: 'session.archived', archived: true, by: 'fake:alice' });
    add('s', 120, { t: 'session.archived', archived: true, by: 'fake:alice' });
    expect(idx.get('s')!.archivedAt).toBe(110);
    // Putting it away is not activity: when it last changed stays.
    expect(lastAt()).toBe(100);
    add('s', 130, admitted('observe_only'));
    expect(idx.get('s')!.archivedAt).toBe(110);
    // A failed turn's retry admits again an input it had taken (no input on the event): not a new one.
    add('s', 135, { t: 'input.admitted', inputId: 'i_retry', disposition: 'queued' });
    expect(idx.get('s')!.archivedAt).toBe(110);
    add('s', 140, admitted('queued'));
    expect(idx.get('s')!.archivedAt).toBeUndefined();
    add('s', 150, { t: 'session.archived', archived: true, by: 'x' });
    add('s', 160, { t: 'session.archived', archived: false, by: 'x' });
    expect(idx.get('s')!.archivedAt).toBeUndefined();
    expect(lastAt()).toBe(140);
    add('s', 170, { t: 'session.archived', archived: true, by: 'x' });
    expect(idx.get('s')!.archivedAt).toBe(170);
    // Opening again (a build of what is behind: nothing) keeps it.
    expect(new SessionIndex(db, sources(log)).get('s')!.archivedAt).toBe(170);
    // A dirty row of a trimmed log whose session.archived is trimmed away: kept from the old row.
    for (let i = 0; i < 5; i++) add('s', 200 + i, { t: 'notice', code: 'other', message: 'y' });
    expect(log.read('s', 0).some((e) => e.body.t === 'session.archived')).toBe(false);
    db.prepare('UPDATE session_index SET dirty = 1').run();
    expect(new SessionIndex(db, sources(log)).get('s')!.archivedAt).toBe(170);
    // ... but not when what is left of the log put it back.
    add('s', 300, admitted('steer'));
    for (let i = 0; i < 2; i++) add('s', 310 + i, { t: 'notice', code: 'other', message: 'y' });
    db.prepare('UPDATE session_index SET archived_at = 170, dirty = 1').run();
    expect(new SessionIndex(db, sources(log)).get('s')!.archivedAt).toBeUndefined();

    // A build from a whole log gives the same row.
    const full = new MemorySessionLog();
    const live = new SessionIndex(new DatabaseSync(':memory:'), sources(full));
    live.fold(full.append('t', { ...ev(1, { t: 'session.archived', archived: true, by: 'x' }), harness: 'cc' }));
    live.fold(full.append('t', { ...ev(2, { t: 'notice', code: 'other', message: 'y' }), harness: 'cc' }));
    expect({ ...new SessionIndex(new DatabaseSync(':memory:'), sources(full)).get('t'), placed: true }).toEqual({ ...live.get('t'), placed: true });
    expect(live.get('t')!.archivedAt).toBe(1);

    // A table from before the columns: added, every row folded up to its seq (no log has the event yet).
    const odb = new DatabaseSync(':memory:');
    const olog = new MemorySessionLog();
    new SessionIndex(odb, sources(olog));
    olog.append('u', { ...ev(1, { t: 'notice', code: 'other', message: 'y' }), harness: 'cc' });
    new SessionIndex(odb, sources(olog));
    odb.exec('ALTER TABLE session_index DROP COLUMN archived_at; ALTER TABLE session_index DROP COLUMN archived_seq');
    const upgraded = new SessionIndex(odb, sources(olog));
    expect(upgraded.get('u')!.archivedAt).toBeUndefined();
    expect((odb.prepare('SELECT archived_seq FROM session_index WHERE session_key = ?').get('u') as { archived_seq: number }).archived_seq).toBe(1);
    upgraded.fold(olog.append('u', { ...ev(5, { t: 'session.archived', archived: true, by: 'x' }), harness: 'cc' }));
    expect(upgraded.get('u')!.archivedAt).toBe(5);
    // After a rollback an older daemon admits an input and moves the row on without this column: the next open puts it back.
    const e = olog.append('u', { ...ev(6, admitted('new_turn')), harness: 'cc' });
    odb.prepare('UPDATE session_index SET seq = ?, listed_seq = ? WHERE session_key = ?').run(e.seq, e.seq, 'u');
    expect(new SessionIndex(odb, sources(olog)).get('u')!.archivedAt).toBeUndefined();
  });

  it('keeps every native id a session was bound to (a harness may bind a new one mid-way), the earlier ones too, across a build and a rebuild #PL-6 #PL-10', () => {
    const db = new DatabaseSync(':memory:');
    const log = new MemorySessionLog();
    const idx = new SessionIndex(db, sources(log));
    const add = (key: string, ts: number, body: HarnessEvent['body']) => idx.fold(log.append(key, { ...ev(ts, body), harness: 'cc' }));
    add('s', 100, { t: 'session.placed', machine: 'local', cwd: '~/a', kind: 'claude-code', instance: 'cc' });
    add('s', 110, { t: 'session.bound', nativeId: 'n1' });
    add('s', 120, { t: 'session.bound', nativeId: 'n2' });
    add('s', 130, { t: 'session.bound', nativeId: 'n1' });
    expect(idx.get('s')!.natives).toEqual({ cc: 'n1' });
    expect(idx.natives()).toEqual([{ sessionKey: 's', machine: 'local', nativeIds: ['n1', 'n2'] }]);
    const built = new SessionIndex(new DatabaseSync(':memory:'), sources(log));
    expect(built.natives()).toEqual(idx.natives());
    // A dirty row of a trimmed log keeps the ids only it still knows.
    const trimmed = new MemorySessionLog();
    trimmed.append('s', { ...ev(140, { t: 'session.bound', nativeId: 'n3' }), harness: 'cc' });
    db.prepare('UPDATE session_index SET dirty = 1').run();
    const again = new SessionIndex(db, sources(trimmed));
    expect(again.natives()[0]!.nativeIds.sort()).toEqual(['n1', 'n2', 'n3']);
  });

  it('fills firstLine for observed sessions from the first user_message item and backfills existing rows on open #PL-6 #PL-10', () => {
    const db = new DatabaseSync(':memory:');
    const log = new MemorySessionLog();
    const idx = new SessionIndex(db, sources(log));
    const add = (key: string, ts: number, body: HarnessEvent['body']) => idx.fold(log.append(key, { ...ev(ts, body), harness: 'observe' }));

    const decl = { input: 'pane' as const, answers: 'screen' as const, interrupt: 'keys' as const, fidelity: 'transcript' as const };
    add('observe:m1/s1', 100, { t: 'session.bound', nativeId: 'm1/s1', observe: decl });
    add('observe:m1/s1', 105, { t: 'item.completed', item: { itemId: 'u-wake', type: 'user_message', title: 'a background task finished', status: 'completed' } });
    add('observe:m1/s1', 110, { t: 'item.completed', item: { itemId: 'u0', type: 'user_message', title: '(empty)', status: 'completed' } });
    add('observe:m1/s1', 120, { t: 'item.completed', item: { itemId: 'u1', type: 'user_message', title: 'Fix restart bug', inputSummary: '\n  Fix   restart bug\nwith full details', status: 'completed' } });
    add('observe:m1/s1', 130, { t: 'item.completed', item: { itemId: 'u2', type: 'user_message', title: 'Second prompt', status: 'completed' } });
    expect(idx.get('observe:m1/s1')!.firstLine).toBe('Fix restart bug');

    // Existing observed row whose first_line is still NULL (folded by an older daemon): backfilled on open.
    db.prepare('UPDATE session_index SET first_line = NULL WHERE session_key = ?').run('observe:m1/s1');
    expect(idx.get('observe:m1/s1')!.firstLine).toBeUndefined();
    const healed = new SessionIndex(db, sources(log));
    expect(healed.get('observe:m1/s1')!.firstLine).toBe('Fix restart bug');
  });
});
