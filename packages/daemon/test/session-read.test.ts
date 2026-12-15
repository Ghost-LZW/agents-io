import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REF_HANDLE, SessionReadAnswer, errors, type HarnessAdapter, type Origin } from '@agents-io/protocol';
import type { FakeTurnScript } from '@agents-io/testkit';
import { claudeProjectSlug, readClaudeTurns } from '@agents-io/harness-claude-code';
import { cli } from './cli-helpers.js';
import { daemon, until, type World } from './helpers.js';

/*
 * `session.read` (docs/HOSTS.md §4.28; docs/design/session-references §3, §5.4; INVARIANTS RF-1,
 * RF-9): the local person reads a hosted session from the host's log and a harness session on this
 * machine from its transcript (a fake Claude config dir), as a brief, a page or one turn; one handle
 * per reader and target, none for a refused read; `aio session read`.
 */

const DISPLAY: Origin = { kind: 'human', principal: { id: 'external:display', labels: ['external'] }, evidence: 'device_only', via: 'display', adapter: 'display' };
const line = (v: unknown) => `${JSON.stringify(v)}\n`;

/** Binds `hosted-native`, runs a tool, then answers. */
const script: FakeTurnScript = async (t) => {
  t.emit({ t: 'session.bound', nativeId: 'hosted-native' });
  t.emit({ t: 'item.completed', item: { itemId: 'c1', type: 'command', title: 'cat notes', status: 'completed', inputSummary: 'cat notes', result: { preview: 'TOOL OUTPUT', truncated: false, isError: false } } });
  const said = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
  t.emit({ t: 'text.snapshot', text: `echo: ${said}`, final: true }, { audience: 'answer' });
};

function claudeDir() {
  const dir = mkdtempSync(join(tmpdir(), 'aio-read-claude-'));
  const put = (cwd: string, id: string, prompts: string[]) => {
    const folder = join(dir, 'projects', claudeProjectSlug(cwd));
    mkdirSync(folder, { recursive: true });
    let body = '';
    prompts.forEach((p, i) => {
      body += line({ type: 'user', cwd, timestamp: new Date(Date.now() - 60_000 + i).toISOString(), message: { role: 'user', content: p } });
      body += line({ type: 'assistant', cwd, message: { id: `m${i}`, role: 'assistant', content: [{ type: 'text', text: `ok ${i}` }], stop_reason: 'end_turn' } });
    });
    writeFileSync(join(folder, `${id}.jsonl`), body);
  };
  return { dir, put };
}

async function world(readTurns?: HarnessAdapter['readTurns']) {
  const dir = mkdtempSync(join(tmpdir(), 'aio-read-'));
  const w = await daemon({
    dir,
    raw: { harnesses: { cc: { use: 'claude-code' } }, agents: { coder: { harness: 'cc' } }, defaultAgent: 'coder', topicTitles: { enabled: false } },
    script,
    ...(readTurns ? { declares: { readTurns } as never } : {}),
  });
  return { w, work: join(dir, 'work') };
}

const settled = (w: World, key: string, turns = 1) => until(() => w.gw.sessions().find((s) => s.sessionKey === key)?.state === 'idle' && w.gw.hub.log.read(key, 0).filter((e) => e.body.t === 'turn.completed').length >= turns);
const refCount = (w: World) => (w.gw as unknown as { refs: { count(): number } }).refs.count();

describe('session.read', () => {
  it('a hosted session from the log: the owner\'s prompts and the final answers, never the tools; one handle per reader and target; a page and one turn; the answer valid #RF-1 #RF-9', async () => {
    const { w } = await world();
    const c = await w.client();
    await c.input('s1', 'Fix the README');
    await settled(w, 's1');
    await c.input('s1', 'and the examples');
    await settled(w, 's1', 2);
    const a = await c.sessionRead({ target: { session: 's1' } });
    expect(errors(SessionReadAnswer, a)).toEqual([]);
    expect(a.ref).toMatch(REF_HANDLE);
    expect(a).toMatchObject({ mode: 'brief', source: 'log', target: { session: 's1' }, turns: { total: 2, first: 1, last: 2 } });
    const lines = a.text.split('\n');
    expect(lines[0]).toMatch(new RegExp(`^\\[agents-io reference ${a.ref}: a claude-code session on local in \\S+, "Fix the README" \\(hosted s1, idle\\), 2 turns, .*source log\\.$`));
    expect(lines.slice(2)).toEqual(['| owner: Fix the README', '| answer: echo: Fix the README', '| owner: and the examples', '| answer: echo: and the examples', `[end of reference ${a.ref}]`]);
    expect(a.text).not.toMatch(/TOOL OUTPUT|cat notes/);
    // The same reader, the same target: the same handle, by target or by handle.
    expect((await c.sessionRead({ target: { session: 's1' } })).ref).toBe(a.ref);
    expect((await c.sessionRead({ ref: a.ref })).text).toBe(a.text);
    expect(refCount(w)).toBe(1);
    const page = await c.sessionRead({ ref: a.ref, before: 2, limit: 5 });
    expect(page).toMatchObject({ mode: 'page', turns: { total: 2, first: 1, last: 1 } });
    expect(page.more).toBeUndefined();
    expect(page.text.split('\n').slice(2)).toEqual(['| owner: Fix the README', '| answer: echo: Fix the README', `[end of reference ${a.ref}]`]);
    const turn = await c.sessionRead({ ref: a.ref, turn: 2 });
    expect(turn.text.split('\n')[0]).toContain('turn 2 of 2');
    await expect(c.sessionRead({ ref: a.ref, turn: 3 })).rejects.toMatchObject({ code: 'bad_request' });
    // Nothing of what was read is in the log.
    expect(w.gw.hub.log.read('s1', 0).some((e) => JSON.stringify(e).includes(a.ref))).toBe(false);
  });

  it('locates a buried correction with fewer calls and response bytes than paging #RF-1 #RF-9', async () => {
    const { w } = await world();
    const c = await w.client();
    for (let turn = 1; turn <= 41; turn++) {
      const message = turn === 1 ? 'Use port 8000' : turn === 21 ? 'Correction [v2]: use port 8080' : 'Ordinary progress. '.repeat(24);
      await c.input('search', message);
      await settled(w, 'search', turn);
    }
    const brief = await c.sessionRead({ target: { session: 'search' } });
    expect(brief.text).not.toContain('8080');
    const { ref } = brief;
    const result = await c.sessionRead({ ref, search: 'Correction [v2]' });
    expect(errors(SessionReadAnswer, result)).toEqual([]);
    expect(result).toMatchObject({ mode: 'search', turns: { first: 1, last: 41, total: 41 },
      hits: [{ turn: 21, field: 'answer', quote: 'echo: Correction [v2]: use port 8080', answerAt: expect.any(Number) }] });
    expect((await c.sessionRead({ ref, search: 'TOOL OUTPUT' })).hits).toEqual([]);
    const first = await c.sessionRead({ ref, search: 'port', limit: 1 });
    expect(first).toMatchObject({ next: 21, more: true, turns: { first: 21, last: 41 } });
    const older = await c.sessionRead({ ref, search: 'port', before: first.next! });
    expect(older).toMatchObject({ turns: { first: 1, last: 20 }, hits: [{ turn: 1 }] });
    expect(older.next).toBeUndefined();
    await expect(c.sessionRead({ ref, turn: 1, search: 'port' })).rejects.toMatchObject({ code: 'bad_request' });
    const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
    const detail = await c.sessionRead({ ref, turn: result.hits![0]!.turn });
    expect(detail.text).toContain('8080');
    let calls = 0, paging = 0, before = 42;
    while (before > 1) {
      const page = await c.sessionRead({ ref, before });
      calls++;
      paging += bytes(page);
      if (page.text.includes('8080')) break;
      before = page.turns.first!;
    }
    console.info({ calls, paging, search: bytes(result), withDetail: bytes(result) + bytes(detail) });
    expect(calls).toBe(3);
    expect(bytes(result) + bytes(detail)).toBeLessThan(paging);
  }, 30000);

  it('a harness session on this machine from its transcript; a native id a hosted session is bound to is that session, from the log #RF-1 #RF-9', async () => {
    const cl = claudeDir();
    const { w, work } = await world((q) => readClaudeTurns(cl.dir, q.nativeId));
    cl.put(work, 'n-1', ['Refactor the parser', 'now the tests']);
    const c = await w.client();
    const r = await c.sessionRead({ target: { machine: 'local', kind: 'claude-code', nativeId: 'n-1' } });
    expect(r).toMatchObject({ source: 'transcript', target: { machine: 'local', kind: 'claude-code', nativeId: 'n-1' }, turns: { total: 2 } });
    expect(r.text.split('\n')[0]).toContain('(not hosted), 2 turns');
    expect(r.text.split('\n').slice(2, -1)).toEqual(['| owner: Refactor the parser', '| answer: ok 0', '| owner: now the tests', '| answer: ok 1']);
    await c.input('s1', 'hello');
    await settled(w, 's1');
    const bound = await c.sessionRead({ target: { machine: 'local', kind: 'claude-code', nativeId: 'hosted-native' } });
    expect(bound).toMatchObject({ source: 'log', target: { session: 's1' } });
    // The bound native id is the session: one handle for both names of it.
    expect((await c.sessionRead({ target: { session: 's1' } })).ref).toBe(bound.ref);
  });

  it('a refused read mints no handle: not allowed for anyone but an owner or a host, not found, another machine not yet, a pane not yet; a handle not given here is not allowed #RF-9', async () => {
    const { w } = await world();
    const c = await w.client();
    await c.input('s1', 'hello');
    await settled(w, 's1');
    const no = await w.gw.sessionRead({ target: { session: 's1' } }, DISPLAY);
    expect(no).toMatchObject({ ok: false, code: 'not_allowed' });
    await expect(c.sessionRead({ target: { session: 'nope' } })).rejects.toMatchObject({ code: 'not_found' });
    await expect(c.sessionRead({ target: { machine: 'box-z', kind: 'claude-code', nativeId: 'x' } })).rejects.toMatchObject({ code: 'not_found' });
    await expect(c.sessionRead({ target: { machine: 'local', kind: 'claude-code', nativeId: 'x' } })).rejects.toMatchObject({ code: 'not_yet' });
    await expect(c.sessionRead({ target: { machine: 'local', pane: { id: 'w1:p1' } } })).rejects.toMatchObject({ code: 'unsupported' });
    await expect(c.sessionRead({ ref: 'rf_0000000000' })).rejects.toMatchObject({ code: 'not_allowed' });
    await expect(c.sessionRead({})).rejects.toMatchObject({ code: 'bad_request' });
    // A turn that does not exist, of a target read for the first time: refused before a handle exists.
    await expect(c.sessionRead({ target: { session: 's1' }, turn: 99 })).rejects.toMatchObject({ code: 'bad_request' });
    expect(refCount(w)).toBe(0);
  });

  it('aio session read prints the brief and its handle; --turn one turn; --json the answer; not found exits 65 #RF-1 #RF-9', async () => {
    const { w } = await world();
    const c = await w.client();
    await c.input('s1', 'Fix the README');
    await settled(w, 's1');
    const sock = ['--socket', w.config.socketPath];
    const one = await cli(['session', 'read', 's1', ...sock]);
    expect(one.code, one.err).toBe(0);
    const ref = one.err.trim();
    expect(ref).toMatch(REF_HANDLE);
    expect(one.out.trimEnd().split('\n').slice(2)).toEqual(['| owner: Fix the README', '| answer: echo: Fix the README', `[end of reference ${ref}]`]);
    const byRef = await cli(['session', 'read', ref, ...sock, '--turn', '1']);
    expect(byRef.out).toContain('turn 1 of 1');
    const json = await cli(['session', 'read', 's1', ...sock, '--json']);
    expect(JSON.parse(json.out)).toEqual(await c.sessionRead({ target: { session: 's1' } }));
    const found = await cli(['session', 'read', ref, ...sock, '--search', 'README', '--json']);
    expect(JSON.parse(found.out)).toMatchObject({ mode: 'search', hits: [{ turn: 1 }] });
    expect((await cli(['session', 'read', ref, ...sock, '--search', 'README'])).out).toContain('| turn 1 answer: echo: Fix the README');
    const bad = await cli(['session', 'read', 'nope', ...sock]);
    expect(bad.code).toBe(65);
    expect(bad.err).toMatch(/^not_found: /);
    // A usage error (exit 2 from the bin).
    await expect(cli(['session', 'read', 's1', ...sock, '--turn', '1', '--limit', '2'])).rejects.toThrow('--turn goes alone');
  });
});
