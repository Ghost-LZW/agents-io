import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClaudeCodeHarness, PAST_HEAD_BYTES, PAST_TAIL_BYTES, claudeConfigDirOf, claudePastSessions, claudeProjectSlug, fileIo, type PastIo } from '../src/index.js';

/*
 * Claude Code's own earlier sessions (feature `sessions.past`, INVARIANTS PL-10): listed from a fake
 * config dir's transcripts, their start and end only; side chains and subagents left out; the
 * slug's collisions told apart by each file's own cwd; newest first, paged by a cursor.
 */

const line = (v: unknown) => `${JSON.stringify(v)}\n`;
const user = (cwd: string, text: unknown, extra: Record<string, unknown> = {}) => line({ type: 'user', cwd, sessionId: 'x', timestamp: '2026-12-01T10:00:00.000Z', message: { role: 'user', content: text }, ...extra });
const assistant = (cwd: string) => line({ type: 'assistant', cwd, timestamp: '2026-12-01T10:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'aio-claude-past-'));
  const projects = join(dir, 'projects');
  const put = (cwd: string, id: string, body: string, mtimeSec: number, folder = claudeProjectSlug(cwd)) => {
    mkdirSync(join(projects, folder), { recursive: true });
    const p = join(projects, folder, `${id}.jsonl`);
    writeFileSync(p, body);
    utimesSync(p, mtimeSec, mtimeSec);
    return p;
  };
  return { dir, projects, put };
}

/** An io that counts the bytes read per file. */
function counting(): { io: PastIo; read: Map<string, number> } {
  const read = new Map<string, number>();
  return {
    read,
    io: {
      readRange(path, position, length) {
        const b = fileIo.readRange(path, position, length);
        read.set(path, (read.get(path) ?? 0) + b.length);
        return b;
      },
    },
  };
}

describe('Claude Code past sessions', () => {
  it('lists the sessions of a directory newest first with their titles: the harness\'s own (a rename over ai-title), else the first typed line; a slug collision, a side chain and subagents are left out #PL-10', async () => {
    const f = fixture();
    // `/w/a/b` and `/w/a-b` share the folder `-w-a-b`; each file says its own cwd.
    f.put('/w/a/b', 's1', user('/w/a/b', 'Fix the README\nplease, all of it') + assistant('/w/a/b'), 1000);
    f.put('/w/a-b', 's2', user('/w/a-b', 'other place') + assistant('/w/a-b'), 2000, claudeProjectSlug('/w/a/b'));
    f.put('/w/a/b', 's3', user('/w/a/b', [{ type: 'text', text: 'Refactor' }]) + line({ type: 'ai-title', aiTitle: 'Refactor the parser', sessionId: 's3' }) + line({ type: 'custom-title', customTitle: 'Parser work', sessionId: 's3' }), 3000);
    // Noise first (a command record, a meta line), then what the person typed.
    f.put('/w/a/b', 's4', user('/w/a/b', '<command-name>/clear</command-name>') + user('/w/a/b', 'meta', { isMeta: true }) + user('/w/a/b', 'Add retries'), 4000);
    // An older Claude Code's side chain next to the sessions, a session with nothing said, and a subagent's transcript in a session's folder.
    f.put('/w/a/b', 'agent-1', user('/w/a/b', 'sub', { isSidechain: true }), 5000);
    f.put('/w/a/b', 's5', user('/w/a/b', 'side', { isSidechain: true }), 6000);
    f.put('/w/a/b', 's6', line({ type: 'summary', summary: 'x' }), 7000);
    mkdirSync(join(f.projects, claudeProjectSlug('/w/a/b'), 's1', 'subagents'), { recursive: true });
    writeFileSync(join(f.projects, claudeProjectSlug('/w/a/b'), 's1', 'subagents', 'agent-x.jsonl'), user('/w/a/b', 'sub'));
    const r = await claudePastSessions(f.dir, { cwd: '/w/a/b', limit: 10 });
    expect(r.next).toBeUndefined();
    expect(r.sessions).toEqual([
      { kind: 'claude-code', nativeId: 's4', cwd: '/w/a/b', title: 'Add retries', titleSource: 'first_message', createdAt: Date.parse('2026-12-01T10:00:00.000Z'), lastAt: 4_000_000, bytes: expect.any(Number) },
      { kind: 'claude-code', nativeId: 's3', cwd: '/w/a/b', title: 'Parser work', titleSource: 'native', createdAt: expect.any(Number), lastAt: 3_000_000, bytes: expect.any(Number) },
      { kind: 'claude-code', nativeId: 's1', cwd: '/w/a/b', title: 'Fix the README', titleSource: 'first_message', createdAt: expect.any(Number), lastAt: 1_000_000, bytes: expect.any(Number) },
    ]);
    // The other directory of the same folder, and `under` its parent: both.
    expect((await claudePastSessions(f.dir, { cwd: '/w/a-b', limit: 10 })).sessions.map((s) => s.nativeId)).toEqual(['s2']);
    expect((await claudePastSessions(f.dir, { cwd: '/w/a', under: true, limit: 10 })).sessions.map((s) => s.nativeId)).toEqual(['s4', 's3', 's1']);
    // No directory: every project folder.
    expect((await claudePastSessions(f.dir, { limit: 10 })).sessions.map((s) => s.nativeId)).toEqual(['s4', 's3', 's2', 's1']);
  });

  it('pages by the cursor: page after page equals one big page; no file past the page is opened; each listed file is read at most 64 KiB from its start and 64 KiB from its end, the title from its end #PL-10', async () => {
    const f = fixture();
    for (let i = 0; i < 7; i++) f.put('/w/p', `p${i}`, user('/w/p', `message ${i}`) + assistant('/w/p'), 1000 + (i < 3 ? 0 : i));
    // A long transcript: its title is in its last lines only.
    f.put('/w/p', 'big', user('/w/p', 'start') + assistant('/w/p').repeat(4000) + line({ type: 'ai-title', aiTitle: 'Long one' }), 5000);
    const all = await claudePastSessions(f.dir, { cwd: '/w/p', limit: 100 });
    expect(all.sessions.map((s) => s.nativeId)).toEqual(['big', 'p6', 'p5', 'p4', 'p3', 'p0', 'p1', 'p2']);
    expect(all.sessions[0]).toMatchObject({ title: 'Long one', titleSource: 'native' });
    const paged: string[] = [];
    let before;
    for (let n = 0; n < 10; n++) {
      const { io, read } = counting();
      const r = await claudePastSessions(f.dir, { cwd: '/w/p', limit: 3, ...(before ? { before } : {}) }, io);
      paged.push(...r.sessions.map((s) => s.nativeId));
      // Only the listed files were opened, each within the bound.
      expect([...read.keys()].sort()).toEqual(r.sessions.map((s) => join(f.projects, claudeProjectSlug('/w/p'), `${s.nativeId}.jsonl`)).sort());
      for (const bytes of read.values()) expect(bytes).toBeLessThanOrEqual(PAST_HEAD_BYTES + PAST_TAIL_BYTES);
      if (!r.next) break;
      before = r.next;
    }
    expect(paged).toEqual(all.sessions.map((s) => s.nativeId));
  });

  it('a file that cannot be read (removed meanwhile, not readable) is passed over, the rest listed; a page goes on from where the last one stopped #PL-10', async () => {
    const f = fixture();
    for (let i = 0; i < 4; i++) f.put('/w/q', `q${i}`, user('/w/q', `message ${i}`) + assistant('/w/q'), 2000 - i);
    const gone = join(f.projects, claudeProjectSlug('/w/q'), 'q1.jsonl');
    const io: PastIo = {
      readRange(path, position, length) {
        if (path === gone) throw Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: 'ENOENT' });
        return fileIo.readRange(path, position, length);
      },
    };
    const first = await claudePastSessions(f.dir, { cwd: '/w/q', limit: 2 }, io);
    expect(first.sessions.map((s) => s.nativeId)).toEqual(['q0', 'q2']);
    // A file added after the first page is not before the cursor: the next page goes on without it either way.
    const second = await claudePastSessions(f.dir, { cwd: '/w/q', limit: 2, before: first.next! }, io);
    expect(second.sessions.map((s) => s.nativeId)).toEqual(['q3']);
    expect(second.next).toBeUndefined();
  });

  it('the config dir is the instance\'s: configDir, else its env\'s CLAUDE_CONFIG_DIR, else this process\'s, else ~/.claude; the adapter lists from it #PL-10', async () => {
    expect(claudeConfigDirOf({ configDir: '/c' }, { CLAUDE_CONFIG_DIR: '/p' }, '/h')).toBe('/c');
    expect(claudeConfigDirOf({ env: { CLAUDE_CONFIG_DIR: '/e' } }, { CLAUDE_CONFIG_DIR: '/p' }, '/h')).toBe('/e');
    expect(claudeConfigDirOf({ env: { CLAUDE_CONFIG_DIR: undefined } }, { CLAUDE_CONFIG_DIR: '/p' }, '/h')).toBe('/h/.claude');
    expect(claudeConfigDirOf({}, { CLAUDE_CONFIG_DIR: '/p' }, '/h')).toBe('/p');
    expect(claudeConfigDirOf({}, {}, '/h')).toBe('/h/.claude');
    const f = fixture();
    f.put('/w/q', 'q1', user('/w/q', 'hello') + assistant('/w/q'), 1000);
    const a = new ClaudeCodeHarness({ configDir: f.dir });
    expect((await a.pastSessions({ limit: 5 })).sessions.map((s) => s.nativeId)).toEqual(['q1']);
    // A config dir without projects lists nothing.
    expect(await new ClaudeCodeHarness({ configDir: join(f.dir, 'none') }).pastSessions({ limit: 5 })).toEqual({ sessions: [] });
  });
});
