import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { HarnessEvent, Origin } from '@agents-io/protocol';
import { MemorySessionLog, type SessionLog } from '@agents-io/session';
import { SessionIndex, normalizeSessionPath, type IndexSources } from '../src/session-index.js';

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
    {
      t: 'item.completed',
      item: {
        itemId: `fc_${ts}`,
        type: 'file_change',
        title: 'Edit',
        status: pick(['completed', 'completed', 'failed'] as const),
        detail: { kind: 'file', files: [{ path: pick(['src/a.ts', 'src/b.ts', '/etc/outside.conf']), op: 'edit', added: Math.floor(r() * 5), removed: Math.floor(r() * 3) }] },
      },
    },
    {
      t: 'item.completed',
      item: {
        itemId: `rd_${ts}`,
        type: 'tool',
        title: 'Read',
        status: 'completed',
        detail: { kind: 'read', files: [{ path: pick(['src/a.ts', '~/notes.md', '/var/other.log']), op: 'read' }] },
      },
    },
    {
      t: 'diff.updated',
      files: [{ path: pick(['src/a.ts', 'src/b.ts']), added: Math.floor(r() * 8), removed: Math.floor(r() * 4) }],
    },
  ] as HarnessEvent['body'][]);
  return { harness, e: { ...ev(ts, body), ...(r() < 0.8 ? { turnId: pick(['t1', 't2']) } : {}) } };
}

function sources(log: SessionLog, tables: IndexSources['tables'] = () => ({}), home = '/home/dev'): IndexSources {
  return {
    heads: () => new Map(log.sessions().map((k) => [k, log.head(k)])),
    read: (k, from) => log.read(k, from),
    tableSessions: () => [],
    tables,
    home,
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
        expect(live.files(key)).toEqual(built.files(key));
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

    // The harness's placeholders for what was pasted (`[Image #N]`, `[Pasted text #N +M lines]`) are no title's words.
    const live = '现在[Image #1] 新建agent 的逻辑还是非常令人迷惑的，[Image #2] 然后';
    add('observe:m1/s2', 100, { t: 'session.bound', nativeId: 'm1/s2', observe: decl });
    add('observe:m1/s2', 110, { t: 'item.completed', item: { itemId: 'u1', type: 'user_message', title: `${live} [2 images]`, inputSummary: live, status: 'completed' } });
    expect(idx.get('observe:m1/s2')!.firstLine).toBe('现在 新建agent 的逻辑还是非常令人迷惑的， 然后');
    // A prompt of placeholders only is titled as one without text is: by its item title (`[1 image]`).
    add('observe:m1/s3', 100, { t: 'session.bound', nativeId: 'm1/s3', observe: decl });
    add('observe:m1/s3', 110, { t: 'item.completed', item: { itemId: 'u1', type: 'user_message', title: '[Image #1] [1 image]', inputSummary: '[Image #1]', status: 'completed' } });
    expect(idx.get('observe:m1/s3')!.firstLine).toBe('[1 image]');

    // Existing observed row whose first_line is still NULL (folded by an older daemon): backfilled on open.
    db.prepare('UPDATE session_index SET first_line = NULL WHERE session_key = ?').run('observe:m1/s1');
    expect(idx.get('observe:m1/s1')!.firstLine).toBeUndefined();
    const healed = new SessionIndex(db, sources(log));
    expect(healed.get('observe:m1/s1')!.firstLine).toBe('Fix restart bug');
  });

  it('folds item.detail (file/read) and diff.updated without double-counting, normalizes paths (cwd-relative, ~/…, outside), scopes owner vs non-owner views, migrates legacy hashes, caps at 500, and rebuilds identically #SI-4 #PL-6', () => {
    // Path normalization rules: inside cwd vs outside cwd (home-shortened or normalized absolute).
    expect(normalizeSessionPath('/home/dev/repo/src/app.ts', '/home/dev/repo', '/home/dev')).toEqual({ kind: 'inside', path: 'src/app.ts' });
    expect(normalizeSessionPath('~/repo/src/app.ts', '~/repo', '/home/dev')).toEqual({ kind: 'inside', path: 'src/app.ts' });
    expect(normalizeSessionPath('/home/dev/notes/todo.md', '/home/dev/repo', '/home/dev')).toMatchObject({ kind: 'outside', path: '~/notes/todo.md' });
    expect(normalizeSessionPath('/etc/hosts', '/home/dev/repo', '/home/dev')).toMatchObject({ kind: 'outside', path: '/etc/hosts' });
    expect(normalizeSessionPath('~/../etc/passwd', '/home/dev/repo', '/home/dev')).toMatchObject({ kind: 'outside', path: '/home/etc/passwd' });
    expect(normalizeSessionPath('../../etc/hosts', '/home/dev/repo', '/home/dev')).toMatchObject({ kind: 'outside', path: '/home/etc/hosts' });

    const db = new DatabaseSync(':memory:');
    const log = new MemorySessionLog();
    const idx = new SessionIndex(db, sources(log));
    const add = (ts: number, body: HarnessEvent['body'], turnId?: string, itemId?: string) =>
      idx.fold(log.append('s', { ...ev(ts, body), harness: 'cc', ...(turnId ? { turnId } : {}), ...(itemId ? { itemId } : {}) }));

    add(1000, { t: 'session.placed', machine: 'local', cwd: '/home/dev/repo', kind: 'claude-code', instance: 'cc' });

    // Turn 1 (Claude order): item.started (ignored) -> item.completed (+4 -0) -> diff.updated (+4 -0) -> item.completed (+1 -1) -> diff.updated (+5 -1).
    add(1010, { t: 'item.started', item: { itemId: 'c1', type: 'file_change', title: 'Write', status: 'running', detail: { kind: 'file', files: [{ path: '/home/dev/repo/src/app.ts', op: 'create' }] } } }, 't1', 'c1');
    add(1020, { t: 'item.completed', item: { itemId: 'c1', type: 'file_change', title: 'Write', status: 'completed', detail: { kind: 'file', files: [{ path: '/home/dev/repo/src/app.ts', op: 'create', added: 4, removed: 0 }] } } }, 't1', 'c1');
    add(1021, { t: 'diff.updated', files: [{ path: 'src/app.ts', added: 4, removed: 0 }] }, 't1');
    add(1030, { t: 'item.completed', item: { itemId: 'c2', type: 'file_change', title: 'Edit', status: 'completed', detail: { kind: 'file', files: [{ path: 'src/app.ts', op: 'edit', added: 1, removed: 1 }] } } }, 't1', 'c2');
    add(1031, { t: 'diff.updated', files: [{ path: 'src/app.ts', added: 5, removed: 1 }] }, 't1');

    // Failed edit is ignored.
    add(1035, { t: 'item.completed', item: { itemId: 'c_fail', type: 'file_change', title: 'Edit', status: 'failed', detail: { kind: 'file', files: [{ path: 'src/app.ts', op: 'edit', added: 99, removed: 99 }] } } }, 't1', 'c_fail');

    // Read on same file + a ~/ file + two distinct outside files (one accessed twice).
    add(1040, { t: 'item.completed', item: { itemId: 'r1', type: 'tool', title: 'Read', status: 'completed', detail: { kind: 'read', files: [{ path: '/home/dev/repo/src/app.ts', op: 'read' }] } } }, 't1', 'r1');
    add(1050, { t: 'item.completed', item: { itemId: 'r2', type: 'tool', title: 'Read', status: 'completed', detail: { kind: 'read', files: [{ path: '/home/dev/notes.md', op: 'read' }, { path: '/etc/hosts', op: 'read' }, { path: '/etc/hosts', op: 'read' }, { path: '/var/log/sys.log', op: 'read' }] } } }, 't1', 'r2');

    // Turn 2 (Codex diff-only order): item.completed with no counts -> cumulative diff.updated (+10 -2) -> cumulative diff.updated (+15 -4).
    add(2000, { t: 'item.completed', item: { itemId: 'cx1', type: 'file_change', title: 'Edit', status: 'completed', detail: { kind: 'file', files: [{ path: 'src/app.ts', op: 'edit' }] } } }, 't2', 'cx1');
    add(2001, { t: 'diff.updated', files: [{ path: 'src/app.ts', added: 10, removed: 2 }] }, 't2');
    add(2002, { t: 'diff.updated', files: [{ path: 'src/app.ts', added: 15, removed: 4 }] }, 't2');

    // Turn 3 (ACP order): diff.updated arrives before item.completed for the same tool call.
    add(3000, { t: 'diff.updated', files: [{ path: 'src/acp.ts', added: 3, removed: 1 }] }, 't3', 'acp1');
    add(3001, { t: 'item.completed', item: { itemId: 'acp1', type: 'file_change', title: 'Edit', status: 'completed', detail: { kind: 'file', files: [{ path: 'src/acp.ts', op: 'edit', added: 3, removed: 1 }] } } }, 't3', 'acp1');

    // Default (fail-closed / non-owner holder): omits every path outside cwd (both ~/notes.md and /etc/hosts, /var/log/sys.log) and counts them in `outside`.
    const nonOwnerAns = idx.files('s');
    expect(nonOwnerAns).toEqual({
      files: [
        { path: 'src/acp.ts', changed: { added: 3, removed: 1 }, lastAt: 3001, lastItemId: 'acp1' },
        { path: 'src/app.ts', changed: { added: 20, removed: 5 }, read: true, lastAt: 2002, lastItemId: 'cx1' },
      ],
      outside: 3,
      truncated: false,
    });
    expect(JSON.stringify(nonOwnerAns)).not.toContain('/etc/hosts');
    expect(JSON.stringify(nonOwnerAns)).not.toContain('sys.log');
    expect(JSON.stringify(nonOwnerAns)).not.toContain('notes.md');

    // Owner view (`allowOutside: true`): shows all recorded paths with `outside: true` on outside entries and `outside: 0`.
    const ownerAns = idx.files('s', { allowOutside: true });
    expect(ownerAns).toEqual({
      files: [
        { path: 'src/acp.ts', changed: { added: 3, removed: 1 }, lastAt: 3001, lastItemId: 'acp1' },
        { path: 'src/app.ts', changed: { added: 20, removed: 5 }, read: true, lastAt: 2002, lastItemId: 'cx1' },
        { path: '/etc/hosts', read: true, outside: true, lastAt: 1050, lastItemId: 'r2' },
        { path: '/var/log/sys.log', read: true, outside: true, lastAt: 1050, lastItemId: 'r2' },
        { path: '~/notes.md', read: true, outside: true, lastAt: 1050, lastItemId: 'r2' },
      ],
      outside: 0,
      truncated: false,
    });

    // ExtraDir elevates ~/notes.md (under /home/dev) into scope for non-owners too and drops `outside: true` for owner.
    const withExtraNonOwner = idx.files('s', { allowOutside: false, extraDirs: ['/home/dev'] });
    expect(withExtraNonOwner.files.map((f) => f.path)).toEqual(['src/acp.ts', 'src/app.ts', '~/notes.md']);
    expect(withExtraNonOwner.outside).toBe(2);
    const withExtraOwner = idx.files('s', { allowOutside: true, extraDirs: ['/home/dev'] });
    expect(withExtraOwner.files.find((f) => f.path === '~/notes.md')?.outside).toBeUndefined();
    expect(withExtraOwner.files.find((f) => f.path === '/etc/hosts')?.outside).toBe(true);

    // Full rebuild from log gives identical answers for both owner and non-owner (#PL-6).
    const rebuilt = new SessionIndex(new DatabaseSync(':memory:'), sources(log));
    expect(rebuilt.files('s')).toEqual(nonOwnerAns);
    expect(rebuilt.files('s', { allowOutside: true })).toEqual(ownerAns);

    // Pre-migration DB upgrade (old schema had hashed `/etc/hosts` & `/var/log/sys.log` in session_files_outside and `files_outside_seq = NULL`):
    // opening automatically re-folds untrimmed logs and recovers real outside paths without manual rebuild (#PL-6).
    db.exec("DELETE FROM session_files WHERE path IN ('/etc/hosts', '/var/log/sys.log')");
    db.exec('UPDATE session_files SET outside = 0');
    db.exec("INSERT INTO session_files_outside (session_key, path_hash) VALUES ('s', 'legacyhash1'), ('s', 'legacyhash2')");
    db.exec('UPDATE session_index SET files_outside_seq = NULL');
    const upgraded = new SessionIndex(db, sources(log));
    expect(upgraded.files('s')).toEqual(nonOwnerAns);
    expect(upgraded.files('s', { allowOutside: true })).toEqual(ownerAns);

    // Trimmed pre-migration log preserves unrecoverable pre-trim hashes in `session_files_outside`,
    // marks legacy `~/...` rows as `outside = 1`, and recovers retained outside paths without double-counting (#PL-6).
    const trimmedDb = new DatabaseSync(':memory:');
    const trimmedLog = new MemorySessionLog({ retain: 1 });
    const tIdx = new SessionIndex(trimmedDb, sources(trimmedLog));
    const addT = (ts: number, body: HarnessEvent['body'], turnId?: string) =>
      tIdx.fold(trimmedLog.append('tr', { ...ev(ts, body), harness: 'cc', ...(turnId ? { turnId } : {}) }));
    addT(1000, { t: 'session.placed', machine: 'local', cwd: '/home/dev/repo', kind: 'claude-code', instance: 'cc' });
    addT(1010, { t: 'item.completed', item: { itemId: 'p1', type: 'file_change', title: 'Edit', status: 'completed', detail: { kind: 'file', files: [{ path: '/home/dev/repo/old.ts', op: 'edit', added: 2, removed: 0 }, { path: '/etc/pruned.conf', op: 'edit', added: 1, removed: 0 }] } } }, 't1');
    addT(1020, { t: 'item.completed', item: { itemId: 'p2', type: 'file_change', title: 'Edit', status: 'completed', detail: { kind: 'file', files: [{ path: '/etc/retained.conf', op: 'edit', added: 3, removed: 1 }, { path: '/home/dev/other.md', op: 'edit', added: 4, removed: 0 }] } } }, 't2');
    // Simulate pre-migration state where /etc/pruned.conf & /etc/retained.conf were hashed and seq 1..2 were trimmed from log (retain: 1 keeps only seq 3).
    const prunedHash = (normalizeSessionPath('/etc/pruned.conf', '/home/dev/repo', '/home/dev') as { hash: string }).hash;
    const retainedHash = (normalizeSessionPath('/etc/retained.conf', '/home/dev/repo', '/home/dev') as { hash: string }).hash;
    trimmedDb.exec("DELETE FROM session_files WHERE path IN ('/etc/pruned.conf', '/etc/retained.conf')");
    trimmedDb.exec('UPDATE session_files SET outside = 0');
    trimmedDb.prepare('INSERT INTO session_files_outside (session_key, path_hash) VALUES (?, ?)').run('tr', prunedHash);
    trimmedDb.prepare('INSERT INTO session_files_outside (session_key, path_hash) VALUES (?, ?)').run('tr', retainedHash);
    trimmedDb.exec('UPDATE session_index SET files_outside_seq = NULL');
    const trimmedUpgraded = new SessionIndex(trimmedDb, sources(trimmedLog));
    const trimmedOwner = trimmedUpgraded.files('tr', { allowOutside: true });
    // Pre-trim inside file old.ts preserved; ~/other.md preserved & tagged outside: true; retained /etc/retained.conf recovered; pruned /etc/pruned.conf stays counted in `outside: 1`.
    expect(trimmedOwner.files.find((f) => f.path === 'old.ts')?.changed).toEqual({ added: 2, removed: 0 });
    expect(trimmedOwner.files.find((f) => f.path === '~/other.md')).toMatchObject({ outside: true, changed: { added: 4, removed: 0 } });
    expect(trimmedOwner.files.find((f) => f.path === '/etc/retained.conf')).toMatchObject({ outside: true, changed: { added: 3, removed: 1 } });
    expect(trimmedOwner.outside).toBe(1);
    const trimmedNonOwner = trimmedUpgraded.files('tr', { allowOutside: false });
    expect(trimmedNonOwner.files.map((f) => f.path)).toEqual(['old.ts']);
    expect(trimmedNonOwner.outside).toBe(3);

    // Rollback-then-re-upgrade on a trimmed log must NOT double-count earlier retained events <= filesOutsideTo (#PL-6).
    const rbDb = new DatabaseSync(':memory:');
    const rbLog = new MemorySessionLog({ retain: 2 });
    const rbIdx = new SessionIndex(rbDb, sources(rbLog));
    const addRb = (ts: number, body: HarnessEvent['body'], turnId?: string) =>
      rbIdx.fold(rbLog.append('rb', { ...ev(ts, body), harness: 'cc', ...(turnId ? { turnId } : {}) }));
    addRb(1000, { t: 'session.placed', machine: 'local', cwd: '/home/dev/repo', kind: 'claude-code', instance: 'cc' });
    addRb(1010, { t: 'item.completed', item: { itemId: 'rb1', type: 'file_change', title: 'Edit', status: 'completed', detail: { kind: 'file', files: [{ path: '/etc/rb.conf', op: 'edit', added: 5, removed: 0 }] } } }, 't1');
    addRb(1020, { t: 'item.completed', item: { itemId: 'rb2', type: 'file_change', title: 'Edit', status: 'completed', detail: { kind: 'file', files: [{ path: '/etc/rb.conf', op: 'edit', added: 3, removed: 0 }] } } }, 't2');
    // Simulate new daemon folded seq 2 (files_outside_seq=2), then older daemon rolled back and folded seq 3 (files_seq=3, hashed /etc/rb.conf into session_files_outside, left /etc/rb.conf at +5).
    const rbHash = (normalizeSessionPath('/etc/rb.conf', '/home/dev/repo', '/home/dev') as { hash: string }).hash;
    rbDb.prepare("UPDATE session_files SET added = 5 WHERE session_key = 'rb' AND path = '/etc/rb.conf'").run();
    rbDb.prepare('INSERT OR IGNORE INTO session_files_outside (session_key, path_hash) VALUES (?, ?)').run('rb', rbHash);
    rbDb.prepare("UPDATE session_index SET files_outside_seq = 2, files_seq = 3 WHERE session_key = 'rb'").run();
    const rbUpgraded = new SessionIndex(rbDb, sources(rbLog));
    // Must add ONLY seq 3 (+3 -> total +8), NOT double-count seq 2 (+5 -> +13).
    expect(rbUpgraded.files('rb', { allowOutside: true }).files.find((f) => f.path === '/etc/rb.conf')?.changed).toEqual({ added: 8, removed: 0 });
    expect(rbUpgraded.files('rb', { allowOutside: true }).outside).toBe(0);

    // Completely-trimmed pre-migration session (!heads.has(key)) still marks legacy ~/… rows as outside = 1 (#PL-6).
    const goneDb = new DatabaseSync(':memory:');
    const goneLog = new MemorySessionLog();
    const goneIdx = new SessionIndex(goneDb, sources(goneLog));
    goneIdx.fold(goneLog.append('gone', { ...ev(1000, { t: 'session.placed', machine: 'local', cwd: '/home/dev/repo' }), harness: 'cc' }));
    goneIdx.fold(goneLog.append('gone', { ...ev(1010, { t: 'item.completed', item: { itemId: 'g1', type: 'tool', title: 'Read', status: 'completed', detail: { kind: 'read', files: [{ path: '/home/dev/outside.md', op: 'read' }] } } }), harness: 'cc' }));
    goneDb.exec("UPDATE session_files SET outside = 0 WHERE session_key = 'gone'");
    goneDb.exec("UPDATE session_index SET files_outside_seq = NULL WHERE session_key = 'gone'");
    const emptyLog = new MemorySessionLog();
    const goneUpgraded = new SessionIndex(goneDb, sources(emptyLog));
    expect(goneUpgraded.files('gone', { allowOutside: false })).toEqual({ files: [], outside: 1, truncated: false });
    expect(goneUpgraded.files('gone', { allowOutside: true }).files[0]).toMatchObject({ path: '~/outside.md', outside: true });

    // 500-file cap and `truncated: true`, sorted newest first.
    const bigLog = new MemorySessionLog();
    const bigIdx = new SessionIndex(new DatabaseSync(':memory:'), sources(bigLog));
    bigIdx.fold(bigLog.append('big', { ...ev(1, { t: 'session.placed', machine: 'local', cwd: '/home/dev/repo' }), harness: 'cc' }));
    for (let i = 0; i < 510; i++) {
      bigIdx.fold(
        bigLog.append('big', {
          ...ev(1000 + i, {
            t: 'item.completed',
            item: { itemId: `it_${i}`, type: 'tool', title: 'Read', status: 'completed', detail: { kind: 'read', files: [{ path: `f${String(i).padStart(3, '0')}.ts`, op: 'read' }] } },
          }),
          harness: 'cc',
          turnId: 't1',
        }),
      );
    }
    const bigAns = bigIdx.files('big');
    expect(bigAns.truncated).toBe(true);
    expect(bigAns.files.length).toBe(500);
    expect(bigAns.files[0]!.path).toBe('f509.ts');
    expect(bigAns.files[499]!.path).toBe('f010.ts');
  });

  it('handles interleaved turns, renames, historical cwd upgrade backfill, path edge cases (..env, whitespace, remote ~/), __proto__ & overflow, and producer truncation #SI-4 #PL-6', () => {
    // Path normalization edge cases (#P2-7): ..env inside cwd, whitespace preserved, remote ~/ cwd vs ~/ path.
    expect(normalizeSessionPath('/home/dev/repo/..env', '/home/dev/repo', '/home/dev')).toEqual({ kind: 'inside', path: '..env' });
    expect(normalizeSessionPath('..env', '/home/dev/repo', '/home/dev')).toEqual({ kind: 'inside', path: '..env' });
    expect(normalizeSessionPath(' leading-space.txt ', '/home/dev/repo', '/home/dev')).toEqual({ kind: 'inside', path: ' leading-space.txt ' });
    expect(normalizeSessionPath('~/remote-repo/src/a.ts', '~/remote-repo', '/home/local-daemon')).toEqual({ kind: 'inside', path: 'src/a.ts' });
    expect(normalizeSessionPath('~/other.md', '~/remote-repo', '/home/local-daemon')).toMatchObject({ kind: 'outside', path: '~/other.md' });
    // Remote tilde-space `..` edge cases: self-re-entering stays inside; traversing above `~` never leaks local $HOME.
    expect(normalizeSessionPath('../remote-repo/src/a.ts', '~/remote-repo', '/home/local-daemon')).toEqual({ kind: 'inside', path: 'src/a.ts' });
    expect(normalizeSessionPath('../../etc/hosts', '~/remote-repo', '/home/local-daemon')).toMatchObject({ kind: 'outside', path: '../../etc/hosts' });
    expect(normalizeSessionPath('~/../etc/passwd', '~/remote-repo', '/home/local-daemon')).toMatchObject({ kind: 'outside', path: '~/../etc/passwd' });

    const db = new DatabaseSync(':memory:');
    const log = new MemorySessionLog();
    const idx = new SessionIndex(db, sources(log));
    const add = (ts: number, body: HarnessEvent['body'], turnId?: string) =>
      idx.fold(log.append('s', { ...ev(ts, body), harness: 'cc', ...(turnId ? { turnId } : {}) }));

    // Historical cwd #1: /home/dev/repo-a
    add(1000, { t: 'session.placed', machine: 'local', cwd: '/home/dev/repo-a', kind: 'claude-code', instance: 'cc' });

    // Interleaved turns t1 and t2 must not double-count each other (#P2-3).
    add(1010, { t: 'item.completed', item: { itemId: 'i1', type: 'file_change', title: 'Edit', status: 'completed', detail: { kind: 'file', files: [{ path: '/home/dev/repo-a/a.ts', op: 'edit', added: 5, removed: 1 }] } } }, 't1');
    add(1015, { t: 'item.completed', item: { itemId: 'i2', type: 'file_change', title: 'Edit', status: 'completed', detail: { kind: 'file', files: [{ path: '/home/dev/repo-a/a.ts', op: 'edit', added: 3, removed: 0 }] } } }, 't2');
    add(1020, { t: 'diff.updated', files: [{ path: '/home/dev/repo-a/a.ts', added: 5, removed: 1 }] }, 't1');
    add(1025, { t: 'diff.updated', files: [{ path: '/home/dev/repo-a/a.ts', added: 3, removed: 0 }] }, 't2');
    add(1030, { t: 'turn.completed', turnId: 't1', status: 'completed' }, 't1');
    add(1035, { t: 'turn.completed', turnId: 't2', status: 'completed' }, 't2');

    // Rename + matching diff.updated under canonical destination path must not double-count (#P2-4).
    add(1040, { t: 'item.completed', item: { itemId: 'mv1', type: 'file_change', title: 'Edit: 1 file', status: 'completed', detail: { kind: 'file', files: [{ path: '/home/dev/repo-a/old.ts', op: 'move', to: '/home/dev/repo-a/new.ts', added: 2, removed: 1 }] } } }, 't3');
    add(1041, { t: 'diff.updated', files: [{ path: '/home/dev/repo-a/new.ts', added: 2, removed: 1 }] }, 't3');
    add(1042, { t: 'turn.completed', turnId: 't3', status: 'completed' }, 't3');

    // __proto__ / constructor filenames & huge count clamping (#P2-8) + producer cut flag (#P2-9).
    add(1050, {
      t: 'item.completed',
      item: {
        itemId: 'proto1',
        type: 'file_change',
        title: 'Edit',
        status: 'completed',
        detail: {
          kind: 'file',
          files: [
            { path: '__proto__', op: 'edit', added: 1e30, removed: 2 },
            { path: 'constructor', op: 'edit', added: 1, removed: 0 },
          ],
          cut: true,
        },
      },
    }, 't4');
    add(1055, { t: 'turn.completed', turnId: 't4', status: 'completed' }, 't4');

    // Historical cwd #2: session re-bound to /home/dev/repo-b (#P2-6).
    const obsDecl = { input: 'none' as const, answers: 'none' as const, interrupt: 'none' as const, fidelity: 'transcript' as const, cwd: '/home/dev/repo-b' };
    add(2000, { t: 'session.bound', nativeId: 'm/s1', observe: obsDecl });
    add(2010, { t: 'item.completed', item: { itemId: 'b1', type: 'file_change', title: 'Edit', status: 'completed', detail: { kind: 'file', files: [{ path: '/home/dev/repo-b/b.ts', op: 'edit', added: 4, removed: 0 }] } } }, 't5');

    const expected = idx.files('s');
    expect(expected.truncated).toBe(true); // producer `cut: true` even though only 5 files exist
    const byPath = new Map(expected.files.map((f) => [f.path, f]));
    expect(byPath.get('a.ts')?.changed).toEqual({ added: 8, removed: 1 });
    expect(byPath.get('new.ts')?.changed).toEqual({ added: 2, removed: 1 });
    expect(byPath.has('old.ts')).toBe(false);
    expect(byPath.get('__proto__')?.changed).toEqual({ added: 10_000_000, removed: 2 });
    expect(byPath.get('constructor')?.changed).toEqual({ added: 1, removed: 0 });
    expect(byPath.get('b.ts')?.changed).toEqual({ added: 4, removed: 0 });
    expect(JSON.parse(JSON.stringify(expected))).toEqual(expected);

    // Upgrade backfill across historical cwd change must match live folding identically (#P2-6, #PL-6).
    db.exec('DELETE FROM session_files; DELETE FROM session_files_outside; UPDATE session_index SET files_seq = NULL, files_turn_json = NULL, files_truncated = 0');
    const upgraded = new SessionIndex(db, sources(log));
    expect(upgraded.files('s')).toEqual(expected);

    // Fresh full rebuild must match identically (#PL-6).
    const rebuilt = new SessionIndex(new DatabaseSync(':memory:'), sources(log));
    expect(rebuilt.files('s')).toEqual(expected);
  });
});

describe('standalone question selection', () => {
  it('accepts an empty first prompt before placement and ignores superseded or ended reports #SI-2 #PL-6', () => {
    const db = new DatabaseSync(':memory:');
    const log = new MemorySessionLog();
    const idx = new SessionIndex(db, sources(log));
    const add = (key: string, body: HarnessEvent['body']) => {
      const e = log.append(key, { ...ev(100 + log.head(key), body), harness: 'cc', generation: 1 });
      idx.fold(e);
      return e;
    };
    const ready = { t: 'session.ready', nativeId: 'id', nativeTitle: { labelId: 'tab', title: 'Diagram review' } } as const;
    for (const key of ['direct', 'ended']) {
      add(key, { t: 'input.admitted', inputId: 'in', disposition: 'new_turn', input: {
        inputId: 'in', origin: { kind: 'human', principal: { id: 'person', labels: ['owner'] }, evidence: 'device_only', via: 'local', adapter: 'local' },
        content: [], replyRoute: null, channelContext: {},
      } });
      add(key, { t: 'session.placed', autoTitle: true, machine: 'local' });
      add(key, { t: 'session.bound', nativeId: 'id', observe: { input: 'pane', answers: 'none', interrupt: 'none', origin: 'pane',
        fidelity: 'transcript', pane: { mux: 'herdr', server: 'default', id: 'p' }, labelId: 'tab' } });
      if (key === 'ended') add(key, { t: 'notice', code: 'session_ended', message: 'ended' });
      add(key, { t: 'session.titled', by: 'person', title: 'My title' });
      const stale = add(key, ready);
      add(key, { t: 'session.titled', by: 'person', title: null });
      idx.fold(stale);
      expect(idx.get(key)?.nativeTitle).toBeUndefined();
      add(key, ready);
    }
    const replay = new DatabaseSync(':memory:');
    for (const index of [idx, new SessionIndex(replay, sources(log))]) {
      expect(index.get('direct')?.firstLine).toBeUndefined();
      expect(index.get('direct')?.nativeTitle).toBe('Diagram review');
      expect(index.get('ended')?.nativeTitle).toBeUndefined();
    }
    replay.close();
    db.close();
  });

  it('requires a submitted owner input for native naming, including a queued edit without a usable line #SI-2 #PL-6', () => {
    const db = new DatabaseSync(':memory:');
    const log = new MemorySessionLog({ retain: 4 });
    let idx = new SessionIndex(db, sources(log));
    const key = 'direct';
    const add = (body: HarnessEvent['body'], generation = 2) => {
      const e = log.append(key, { ...ev(100 + log.head(key), body), harness: 'cc', generation });
      idx.fold(e);
      return e;
    };
    const owner: Origin = { kind: 'human', principal: { id: 'person', labels: ['owner'] }, evidence: 'device_only', via: 'local', adapter: 'local' };
    const admit = (id: string, text: string, disposition: 'new_turn' | 'queued' | 'observe_only' = 'new_turn', origin = owner, edited = false) =>
      add({ t: 'input.admitted', inputId: id, disposition, ...(edited ? { edited: true } : {}),
        input: { inputId: id, origin, content: [{ type: 'text', text }], replyRoute: null, channelContext: {} } });
    const report = (title: string, generation = 2) => add({ t: 'session.ready', nativeId: 'id', nativeTitle: { labelId: 'owned', title } }, generation);
    add({ t: 'session.placed', autoTitle: true, machine: 'local', agent: 'helper' });
    add({ t: 'session.bound', nativeId: 'id', observe: { input: 'pane', answers: 'none', interrupt: 'none', origin: 'pane',
      fidelity: 'transcript', pane: { mux: 'herdr', server: 'default', id: 'p' }, labelId: 'owned' } });
    report('Too early');
    admit('observed', 'Context only', 'observe_only');
    admit('external', 'A peer question', 'new_turn', { ...owner, kind: 'peer', principal: { id: 'external', labels: [] } });
    admit('guest', 'git status', 'new_turn', { ...owner, principal: { id: 'guest', labels: [] } });
    admit('agent', 'Start the job', 'new_turn', { ...owner, kind: 'agent' });
    admit('brief', '# Task: review\nPrivate brief');
    admit('wake', '[agents-io wake: 1 item]');
    admit('cancel', 'git status', 'queued');
    admit('reject', 'Another draft', 'queued');
    admit('control', 'Pending text', 'queued');
    admit('control', 'Worker task: build', 'queued', owner, true);
    report('Still pending');
    add({ t: 'input.cancelled', inputIds: ['cancel'], reason: 'withdrawn' });
    add({ t: 'input.rejected', inputIds: ['reject'], reason: 'start_failed' });
    add({ t: 'turn.started', turnId: 't', inputIds: ['control', 'cancel', 'reject'], replyRoute: null });
    report('Discarded input');
    expect(idx.get(key)?.nativeTitle).toBeUndefined();
    expect(idx.get(key)?.firstLine).toBeUndefined();
    expect(idx.get(key)?.autoTitleSeq).toBe(0);

    admit('image', 'Draft description', 'queued');
    admit('image', '[Image #1]', 'queued', owner, true);
    idx = new SessionIndex(db, sources(log));
    report('Unsubmitted edit');
    add({ t: 'input.consumed', turnId: 'image-turn', inputIds: ['image'] });
    for (let i = 0; i < 5; i++) add({ t: 'notice', code: 'other', message: 'progress' });
    db.exec('UPDATE session_index SET dirty = 1');
    idx = new SessionIndex(db, sources(log));
    report('Stale generation', 1);
    report('API key is example');
    expect(idx.get(key)?.nativeTitle).toBeUndefined();
    expect(idx.get(key)?.firstLine).toBeUndefined();
    const ready = report('Layout feedback');
    expect(idx.get(key)).toMatchObject({ nativeTitle: 'Layout feedback', autoTitleSeq: ready.seq });
    admit('next', 'A later question');
    expect(idx.get(key)).toMatchObject({ firstLine: 'A later question', nativeTitle: 'Layout feedback', autoTitleSeq: ready.seq });
    db.close();
  });

  it('keeps self-names separate on upgrade and when either rename is trimmed or cleared #SI-2 #RF-21 #PL-6', () => {
    const db = new DatabaseSync(':memory:');
    const log = new MemorySessionLog({ retain: 2 });
    let idx = new SessionIndex(db, sources(log));
    const rename = (by: string, title: string | null, internal = false) => idx.fold(log.append('s', {
      ...ev(100 + log.head('s'), { t: 'session.titled', by, title }), visibility: internal ? 'internal' : 'participants',
    }));
    const rebuild = () => {
      db.exec('UPDATE session_index SET dirty = 1');
      idx = new SessionIndex(db, sources(log));
    };
    rename('session:s', 'Review');
    db.exec('ALTER TABLE session_index DROP COLUMN self_title');
    idx = new SessionIndex(db, sources(log));
    expect(idx.get('s')?.selfTitle).toBe('Review');
    rename('person', 'Review');
    rename('session:s', 'Check inputs', true);
    rename('session:s', 'Check output', true);
    rebuild();
    expect(idx.get('s')).toMatchObject({ renamedTitle: 'Review', renamedBy: 'person', renamedSeq: 2, selfTitle: 'Check output' });
    rename('person', 'My review');
    rename('person', null);
    rebuild();
    expect(idx.get('s')?.renamedTitle).toBeUndefined();
    expect(idx.get('s')?.selfTitle).toBe('Check output');
    rename('person', 'Final review');
    rename('session:s', null, true);
    rebuild();
    expect(idx.get('s')?.renamedTitle).toBe('Final review');
    expect(idx.get('s')?.selfTitle).toBeUndefined();
    db.close();
  });

  it('waits for a genuine submitted question, honors edits and cancellation, and survives a trimmed rebuild #SI-2 #PL-6', () => {
    const db = new DatabaseSync(':memory:');
    const log = new MemorySessionLog({ retain: 4 });
    let idx = new SessionIndex(db, sources(log));
    const add = (body: HarnessEvent['body']) => {
      const event = log.append('direct', { ...ev(100 + log.head('direct'), body), harness: 'cc' });
      idx.fold(event);
      return event.seq;
    };
    const admit = (id: string, text: string, kind: 'agent' | 'system' | 'peer' | 'human', queued = false, edited = false) => add({
      t: 'input.admitted', inputId: id, disposition: queued ? 'queued' : 'new_turn', ...(edited ? { edited: true } : {}),
      input: {
        inputId: id, origin: { kind, principal: null, via: 'local', adapter: 'test', evidence: 'device_only' },
        content: [{ type: 'text', text }], replyRoute: { channel: 'local', account: 'local', conversationId: 'direct' },
        ...(kind === 'peer' ? { cause: { peer: 'test', basis: 'none' } } : {}), channelContext: { client: 'test' },
      },
    });
    add({ t: 'session.placed', autoTitle: true, machine: 'local', agent: 'helper' });
    admit('a', 'Launch instructions', 'agent');
    admit('b', 'Background wake', 'system');
    admit('c', 'helper', 'human');
    admit('d', 'password=example', 'human');
    add({ t: 'item.completed', item: { itemId: 'echo', type: 'user_message', title: 'Do not use a transcript echo', status: 'completed' } });
    admit('e', 'A draft', 'human', true);
    add({ t: 'input.cancelled', inputIds: ['e'], reason: 'withdrawn' });
    admit('f', 'Mistyped question', 'peer', true);
    admit('f', 'Explain the parser error', 'peer', true, true);
    expect(idx.get('direct')?.firstLine).toBeUndefined();
    idx = new SessionIndex(db, sources(log));
    const seq = add({ t: 'turn.started', turnId: 'turn', inputIds: ['e', 'f'], replyRoute: null });
    expect(idx.get('direct')).toMatchObject({ firstLine: 'Explain the parser error', autoTitleSeq: seq });
    for (let i = 0; i < 6; i++) admit('later-' + i, 'Another heading', 'human');
    db.exec('UPDATE session_index SET dirty = 1');
    const restored = new SessionIndex(db, sources(log));
    expect(restored.get('direct')).toMatchObject({ firstLine: 'Explain the parser error', autoTitleSeq: seq });
    expect(restored.get('direct')?.renamedTitle).toBeUndefined();
    db.close();
  });

  it('leaves historical, role and attached session identity alone #SI-2 #PL-10', () => {
    const db = new DatabaseSync(':memory:');
    const log = new MemorySessionLog();
    const idx = new SessionIndex(db, sources(log));
    const add = (key: string, body: HarnessEvent['body']) =>
      idx.fold(log.append(key, { ...ev(101 + log.head(key), body), harness: 'cc' }));
    const observe = { input: 'none' as const, answers: 'none' as const, interrupt: 'none' as const,
      fidelity: 'transcript' as const, pane: { mux: 'herdr', server: 'default', id: 'p' }, labelId: 'owned' };
    for (const key of ['legacy', 'role', 'attached']) {
      add(key, { t: 'session.placed', machine: 'local', agent: 'helper', ...(key !== 'legacy' ? { autoTitle: true } : {}) });
      add(key, { t: 'input.admitted', inputId: 'in', disposition: 'new_turn', input: {
        inputId: 'in', origin: { kind: 'human', principal: null, evidence: 'device_only', via: 'local', adapter: 'test' },
        content: [{ type: 'text', text: 'Start here' }], replyRoute: null, channelContext: {},
      } });
      if (key === 'role') add(key, { t: 'session.role', role: 'Reviewer', by: 'person' });
      add(key, { t: 'session.bound', nativeId: 'id', observe: key === 'attached' ? observe : { ...observe, origin: 'pane' } });
      add(key, { t: 'session.ready', nativeId: 'id', nativeTitle: { labelId: 'owned', title: 'Unrelated native suggestion' } });
      expect(idx.get(key)?.nativeTitle).toBeUndefined();
      expect(idx.get(key)?.firstLine).toBe('Start here');
    }
    expect(idx.get('legacy')?.autoTitleSeq).toBeUndefined();
    expect(idx.get('role')?.role).toBe('Reviewer');
    db.close();
  });

  it('keeps an unowned chat heading provisional through edits and restart, without qualifying for native naming #SI-2 #PL-6', () => {
    const db = new DatabaseSync(':memory:');
    const log = new MemorySessionLog();
    const src: IndexSources = {
      ...sources(log),
      harnesses: [{ declares: { displayName: 'Sample Assistant' }, defaults: { titleAliases: { programs: ['sample-cli'] } } }],
    };
    let idx = new SessionIndex(db, src);
    const key = 'display:room';
    const add = (body: HarnessEvent['body']) =>
      idx.fold(log.append(key, { ...ev(100 + log.head(key), body), harness: 'cc', generation: 1 }));
    const origin: Origin = { kind: 'peer', principal: { id: 'external:display', labels: ['external'] },
      evidence: 'device_only', via: 'display', adapter: 'display' };
    const queue = (inputId: string, text: string, edited = false) => add({
      t: 'input.admitted', inputId, disposition: 'queued', ...(edited ? { edited: true } : {}),
      input: { inputId, origin, source: { kind: 'a2a' }, content: [{ type: 'text', text }],
        replyRoute: { channel: 'local', account: 'local', conversationId: key }, channelContext: {} },
    });
    add({ t: 'session.placed', machine: 'local', agent: 'helper' });
    queue('withdrawn', 'A cancelled draft');
    add({ t: 'input.cancelled', inputIds: ['withdrawn'], reason: 'withdrawn' });
    queue('rejected', 'A rejected draft');
    add({ t: 'input.rejected', inputIds: ['rejected'], reason: 'start_failed' });
    queue('private', 'An abandoned idea');
    queue('private', 'password=example', true);
    queue('command', 'sample-cli run test\nPrivate details');
    queue('default', 'Sample Assistant');
    queue('accepted', 'A typo');
    const line = 'Explain the delay in the search results and suggest a fix for each slow step';
    queue('accepted', `  ${line}\nDetails`, true);
    idx = new SessionIndex(db, src);
    expect(idx.get(key)?.firstLine).toBeUndefined();
    add({ t: 'input.consumed', turnId: 't', inputIds: ['withdrawn', 'rejected', 'private', 'command', 'default', 'accepted'] });
    add({ t: 'session.bound', nativeId: 'id', observe: { input: 'pane', answers: 'none', interrupt: 'none', origin: 'pane',
      fidelity: 'transcript', pane: { mux: 'herdr', server: 'default', id: 'p' }, labelId: 'owned' } });
    add({ t: 'session.ready', nativeId: 'id', nativeTitle: { labelId: 'owned', title: 'Unexpected suggestion' } });
    const replay = new DatabaseSync(':memory:');
    for (const index of [idx, new SessionIndex(replay, src)]) {
      expect(index.get(key)?.firstLine).toBe(line);
      expect(index.get(key)?.autoTitleSeq).toBeUndefined();
      expect(index.get(key)?.nativeTitle).toBeUndefined();
    }
    expect(db.prepare('SELECT title_input_seq, queued_titles_json FROM session_index').get()).toMatchObject({
      title_input_seq: null, queued_titles_json: null,
    });
    replay.close();
    db.close();
  });

  it('skips control messages and transcript echoes before a plain or opted-in first question #SI-2 #PL-6', () => {
    const db = new DatabaseSync(':memory:');
    const log = new MemorySessionLog();
    const idx = new SessionIndex(db, sources(log));
    for (const key of ['plain', 'owner']) {
      const add = (body: HarnessEvent['body']) => idx.fold(log.append(key, { ...ev(100 + log.head(key), body), harness: 'cc' }));
      const origin: Origin = { kind: 'human', principal: { id: key, labels: key === 'owner' ? ['owner'] : [] },
        evidence: 'device_only', via: 'local', adapter: 'local' };
      const admit = (text: string, from = origin) => {
        const inputId = `i${log.head(key)}`;
        add({ t: 'input.admitted', inputId, disposition: 'new_turn', input: {
          inputId, origin: from, content: [{ type: 'text', text }], replyRoute: null, channelContext: {},
        } });
      };
      add({ t: 'session.placed', machine: 'local', ...(key === 'owner' ? { autoTitle: true } : {}) });
      admit('Launch the worker', { ...origin, kind: 'agent' });
      admit('Check the notification', { ...origin, kind: 'system' });
      admit('Rename this chat', { ...origin, self: true });
      for (const text of ['a background task finished', '<task-notification>', '# Job: dispatch', 'Role: reviewer', 'Your job is to read the brief']) {
        admit(text + '\nDo not use the body');
      }
      expect(db.prepare('SELECT title_input_seq FROM session_index WHERE session_key = ?').get(key)).toMatchObject({ title_input_seq: null });
      admit('git status --short');
      admit('API key is example');
      add({ t: 'item.completed', item: { itemId: 'echo', type: 'user_message', title: 'Echoed setup', status: 'completed' } });
      expect(idx.get(key)?.firstLine).toBeUndefined();
      const heading = 'Why are the latest results missing?';
      admit(heading);
      admit('Another question');
      expect(idx.get(key)?.firstLine).toBe(heading);
      if (key === 'plain') expect(idx.get(key)?.autoTitleSeq).toBeUndefined();
      else expect(idx.get(key)?.autoTitleSeq).toBeGreaterThan(0);
    }
    db.close();
  });

  it('retains a plain pending or submitted heading across log trims without promoting it at placement #SI-2 #PL-6', () => {
    const db = new DatabaseSync(':memory:');
    const log = new MemorySessionLog({ retain: 2 });
    let idx = new SessionIndex(db, sources(log));
    const add = (key: string, body: HarnessEvent['body']) =>
      idx.fold(log.append(key, { ...ev(100 + log.head(key), body), harness: 'cc' }));
    const admit = (key: string, text: string, queued = false, kind: 'peer' | 'human' = 'peer') => {
      const inputId = `i${log.head(key)}`;
      add(key, { t: 'input.admitted', inputId, disposition: queued ? 'queued' : 'new_turn',
        input: { inputId, origin: { kind, principal: null, evidence: 'device_only', via: 'display', adapter: 'display' },
          content: [{ type: 'text', text }], replyRoute: null, channelContext: {} },
      });
      return inputId;
    };
    const rebuild = () => {
      db.exec("UPDATE session_index SET dirty = 1 WHERE session_key = 'plain'");
      idx = new SessionIndex(db, sources(log));
    };
    add('plain', { t: 'session.placed', machine: 'local' });
    const first = admit('plain', 'First question', true);
    for (let i = 0; i < 3; i++) add('plain', { t: 'notice', code: 'other', message: 'progress' });
    rebuild();
    expect(idx.get('plain')?.firstLine).toBeUndefined();
    add('plain', { t: 'turn.started', turnId: 't', inputIds: [first], replyRoute: null });
    expect(idx.get('plain')?.firstLine).toBe('First question');
    for (let i = 0; i < 3; i++) admit('plain', `Later question ${i}`);
    rebuild();
    expect(idx.get('plain')?.firstLine).toBe('First question');
    expect(idx.get('plain')?.autoTitleSeq).toBeUndefined();

    admit('early', 'Before placement');
    expect(idx.get('early')?.firstLine).toBe('Before placement');
    add('early', { t: 'session.placed', machine: 'local', autoTitle: true });
    expect(idx.get('early')?.autoTitleSeq).toBe(0);
    expect(idx.get('early')?.firstLine).toBeUndefined();
    admit('direct', 'From the owner', false, 'human');
    add('direct', { t: 'session.placed', machine: 'local', autoTitle: true });
    expect(idx.get('direct')).toMatchObject({ firstLine: 'From the owner', autoTitleSeq: 2 });
    db.close();
  });

  it('within({ preload: true }) matches uncached get() and archivedAt() and invalidates on fold', () => {
    const db = new DatabaseSync(':memory:');
    const log = new MemorySessionLog();
    const idx = new SessionIndex(db, sources(log));
    const add = (key: string, ts: number, body: HarnessEvent['body']) =>
      idx.fold(log.append(key, { ...ev(ts, body), harness: 'cc' }));
    add('live', 100, { t: 'session.placed', machine: 'local', cwd: '/work/a' });
    add('arch', 200, { t: 'session.placed', machine: 'local', cwd: '/work/b' });
    add('arch', 300, { t: 'session.archived', archived: true });

    const directLive = idx.get('live');
    const directArch = idx.get('arch');
    idx.within(
      () => {
        expect(idx.get('live')).toEqual(directLive);
        expect(idx.get('arch')).toEqual(directArch);
        expect(idx.get('missing')).toBeUndefined();
        expect(idx.archivedAt('live')).toBeUndefined();
        expect(idx.archivedAt('arch')).toBe(300);
        expect(idx.archivedAt('missing')).toBeUndefined();
        // A write during preloaded within() clears memo and exposes the updated state.
        add('live', 400, { t: 'session.archived', archived: true });
        expect(idx.archivedAt('live')).toBe(400);
        expect(idx.get('live')?.archivedAt).toBe(400);
      },
      { preload: true },
    );
    db.close();
  });
});
