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
    expect(third.get('s')).toMatchObject({ modelId: 'm9', modelHarness: 'cc', seq: 13 });
    // A dirty row of a trimmed log: built again from what is left, keeping what only the row still knows.
    db.prepare('UPDATE session_index SET dirty = 1').run();
    const fourth = new SessionIndex(db, sources(log));
    expect(fourth.get('s')).toMatchObject({ cwd: '~/a', natives: { cc: 'n1' }, modelId: 'm9', seq: 13, placed: true });
  });
});
