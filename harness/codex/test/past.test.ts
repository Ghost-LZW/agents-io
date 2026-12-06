import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CODEX_PAST_HEAD_BYTES, CODEX_PAST_PROBE_BYTES, CodexHarness, codexFileIo, codexHomeOf, codexPastSessions, type CodexPastIo } from '../src/index.js';

/*
 * Codex's own earlier sessions (feature `sessions.past`, INVARIANTS PL-10): listed from a fake
 * CODEX_HOME's rollouts (their first lines) and its session index (names); subagent threads and
 * archived sessions left out; newest first, paged by a cursor.
 */

const line = (v: unknown) => `${JSON.stringify(v)}\n`;
const uuid = (n: number) => `0000000${n}-0000-4000-8000-000000000000`;

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'aio-codex-past-'));
  const put = (n: number, cwd: string, rest: string, mtimeSec: number, meta: Record<string, unknown> = {}, day = '2026/12/01') => {
    const dir = join(home, 'sessions', day);
    mkdirSync(dir, { recursive: true });
    const id = uuid(n);
    const p = join(dir, `rollout-2026-12-01T10-00-0${n}-${id}.jsonl`);
    writeFileSync(p, line({ timestamp: '2026-12-01T10:00:00.000Z', type: 'session_meta', payload: { id, timestamp: '2026-12-01T10:00:00.000Z', cwd, originator: 'codex_cli_rs', source: 'cli', base_instructions: { text: 'x'.repeat(200) }, ...meta } }) + rest);
    utimesSync(p, mtimeSec, mtimeSec);
    return { id, path: p };
  };
  const userMsg = (text: string) => line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
  return { home, put, userMsg };
}

describe('Codex past sessions', () => {
  it('lists the rollouts of a directory newest first: the index\'s latest name, else the first typed line (not the instructions or the environment); a subagent\'s thread is left out #PL-10', async () => {
    const f = fixture();
    const a = f.put(1, '/w/app', f.userMsg('# AGENTS.md instructions for /w/app\n...') + f.userMsg('<environment_context>x</environment_context>') + f.userMsg('Add retries\nto the client'), 1000);
    const b = f.put(2, '/w/app', f.userMsg('first'), 2000);
    f.put(3, '/w/app', f.userMsg('sub'), 3000, { source: { subagent: { thread_spawn: {} } } });
    const c = f.put(4, '/w/app/sub', line({ type: 'event_msg', payload: { type: 'user_message', message: 'In the subdirectory' } }), 4000, {}, '2026/11/30');
    f.put(5, '/w/other', f.userMsg('elsewhere'), 5000);
    writeFileSync(join(f.home, 'session_index.jsonl'), line({ id: b.id, thread_name: 'Old name', updated_at: 'x' }) + line({ id: b.id, thread_name: 'Retry policy', updated_at: 'y' }));
    // Archived sessions are not listed.
    mkdirSync(join(f.home, 'archived_sessions'), { recursive: true });
    writeFileSync(join(f.home, 'archived_sessions', `rollout-2026-12-01T10-00-09-${uuid(9)}.jsonl`), line({ type: 'session_meta', payload: { id: uuid(9), cwd: '/w/app' } }));
    const r = await codexPastSessions(f.home, { cwd: '/w/app', limit: 10 });
    expect(r.next).toBeUndefined();
    expect(r.sessions).toEqual([
      { kind: 'codex', nativeId: b.id, cwd: '/w/app', title: 'Retry policy', titleSource: 'native', client: 'codex_cli_rs/cli', createdAt: Date.parse('2026-12-01T10:00:00.000Z'), lastAt: 2_000_000, bytes: expect.any(Number) },
      { kind: 'codex', nativeId: a.id, cwd: '/w/app', title: 'Add retries', titleSource: 'first_message', client: 'codex_cli_rs/cli', createdAt: expect.any(Number), lastAt: 1_000_000, bytes: expect.any(Number) },
    ]);
    expect((await codexPastSessions(f.home, { cwd: '/w/app', under: true, limit: 10 })).sessions.map((s) => s.nativeId)).toEqual([c.id, b.id, a.id]);
    expect((await codexPastSessions(f.home, { cwd: '/w/app', under: true, limit: 10 })).sessions[0]).toMatchObject({ title: 'In the subdirectory', titleSource: 'first_message' });
    expect((await codexPastSessions(f.home, { limit: 10 })).sessions.map((s) => s.cwd)).toEqual(['/w/other', '/w/app/sub', '/w/app', '/w/app']);
  });

  it('pages by the cursor: pages equal one big page; each listed rollout is read at most 64 KiB from its start, a session_meta line longer than that still gives its directory #PL-10', async () => {
    const f = fixture();
    for (let n = 1; n <= 5; n++) f.put(n, '/w/p', f.userMsg(`message ${n}`), n === 5 ? 1000 : 1000 + n);
    // A first line longer than the read (very long instructions).
    f.put(6, '/w/p', f.userMsg('long one'), 900, { base_instructions: { text: 'y'.repeat(100_000) } });
    const all = await codexPastSessions(f.home, { cwd: '/w/p', limit: 100 });
    expect(all.sessions.map((s) => s.nativeId)).toEqual([uuid(4), uuid(3), uuid(2), uuid(1), uuid(5), uuid(6)]);
    expect(all.sessions.at(-1)).toMatchObject({ cwd: '/w/p', createdAt: Date.parse('2026-12-01T10:00:00.000Z') });
    const paged: string[] = [];
    let before;
    for (let i = 0; i < 10; i++) {
      const read = new Map<string, number>();
      const io: CodexPastIo = {
        readRange(p, pos, len) {
          const b = codexFileIo.readRange(p, pos, len);
          read.set(p, (read.get(p) ?? 0) + b.length);
          return b;
        },
      };
      const r = await codexPastSessions(f.home, { cwd: '/w/p', limit: 2, ...(before ? { before } : {}) }, io);
      paged.push(...r.sessions.map((s) => s.nativeId));
      for (const [p, bytes] of read) if (!p.endsWith('session_index.jsonl')) expect(bytes).toBeLessThanOrEqual(CODEX_PAST_HEAD_BYTES);
      if (!r.next) break;
      before = r.next;
    }
    expect(paged).toEqual(all.sessions.map((s) => s.nativeId));
  });

  it('with a directory, each candidate\'s first 4 KiB tell its directory (remembered while it is unchanged), the rest read only for a listed one; a file that cannot be read is passed over; a cut session_meta of a subagent is left out #PL-10', async () => {
    const f = fixture();
    for (let n = 1; n <= 6; n++) f.put(n, n % 2 ? '/w/x' : '/w/y', f.userMsg(`message ${n}`), 1000 + n);
    // A subagent's thread whose session_meta is longer than the read, its source before the cut.
    f.put(7, '/w/x', f.userMsg('sub'), 2000, { source: { subagent: { thread_spawn: {} } }, base_instructions: { text: 'z'.repeat(100_000) } });
    const counted = () => {
      const read = new Map<string, number>();
      const io: CodexPastIo = {
        readRange(p, pos, len) {
          if (p.includes(uuid(3))) throw new Error('EACCES: permission denied');
          const b = codexFileIo.readRange(p, pos, len);
          read.set(p, (read.get(p) ?? 0) + b.length);
          return b;
        },
      };
      return { io, read };
    };
    const a = counted();
    const r = await codexPastSessions(f.home, { cwd: '/w/x', limit: 10 }, a.io);
    expect(r.sessions.map((s) => s.nativeId)).toEqual([uuid(5), uuid(1)]);
    for (const [p, bytes] of a.read) {
      if (p.endsWith('session_index.jsonl')) continue;
      // Another directory's: its first 4 KiB only.
      if (p.includes(uuid(2)) || p.includes(uuid(4)) || p.includes(uuid(6))) expect(bytes).toBeLessThanOrEqual(CODEX_PAST_PROBE_BYTES);
      else expect(bytes).toBeLessThanOrEqual(CODEX_PAST_HEAD_BYTES);
    }
    // Asked again: the other directory's rollouts, unchanged, are not opened.
    const b = counted();
    await codexPastSessions(f.home, { cwd: '/w/x', limit: 10 }, b.io);
    expect([...b.read.keys()].filter((p) => p.includes(uuid(2)) || p.includes(uuid(4)) || p.includes(uuid(6)))).toEqual([]);
  });

  it('the home is the instance\'s: codexHome, else its env\'s CODEX_HOME, else this process\'s, else ~/.codex; the adapter lists from it #PL-10', async () => {
    expect(codexHomeOf({ codexHome: '/c' }, { CODEX_HOME: '/p' }, '/h')).toBe('/c');
    expect(codexHomeOf({ env: { CODEX_HOME: '/e' } }, { CODEX_HOME: '/p' }, '/h')).toBe('/e');
    expect(codexHomeOf({}, { CODEX_HOME: '/p' }, '/h')).toBe('/p');
    expect(codexHomeOf({}, {}, '/h')).toBe('/h/.codex');
    const f = fixture();
    const a = f.put(1, '/w/q', f.userMsg('hello'), 1000);
    expect((await new CodexHarness({ codexHome: f.home }).pastSessions({ limit: 5 })).sessions.map((s) => s.nativeId)).toEqual([a.id]);
    expect(await new CodexHarness({ codexHome: join(f.home, 'none') }).pastSessions({ limit: 5 })).toEqual({ sessions: [] });
  });
});
