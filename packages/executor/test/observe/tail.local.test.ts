import { appendFileSync, readFileSync, renameSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HarnessEvent } from '@agents-io/protocol';
import { CLAUDE_PLAN_HINT, ClaudeTranscriptParser, claudeIsPlan, claudeOpensTurn } from '../../src/observe/parse-claude.js';
import { CLAUDE_SKIP_PREFIXES, claudeKey, findOpening, JsonlTail } from '../../src/observe/tail.js';
import { fixture, tmp } from './helpers.js';

const claudeTail = (path: string, start = 0, maxLine?: number) =>
  new JsonlTail(path, { skipPrefixes: CLAUDE_SKIP_PREFIXES, keyOf: claudeKey, ...(maxLine ? { maxLine } : {}) }, start);
const keys = (lines: { value: unknown }[]) => lines.map((l) => claudeKey(l.value) ?? (l.value as { type?: string }).type);
const line = (uuid: string, extra: Record<string, unknown> = {}) => JSON.stringify({ type: 'system', subtype: 'informational', uuid, ...extra }) + '\n';

/** Writes `text` to a new file and renames it over `path`: a new inode, as an editor or a rewrite does. */
function replace(path: string, text: string) {
  writeFileSync(path + '.new', text);
  renameSync(path + '.new', path);
}

describe('transcript tail (observe-only §4.1)', () => {
  it('reads whole lines only: a line split across two writes is read once, when it is whole', () => {
    const path = join(tmp(), 't.jsonl');
    const whole = line('u1');
    writeFileSync(path, whole.slice(0, 10));
    const t = claudeTail(path);
    expect(t.poll().lines).toEqual([]);
    expect(t.poll().lines).toEqual([]);
    appendFileSync(path, whole.slice(10) + line('u2').slice(0, 5));
    const r = t.poll();
    expect(keys(r.lines)).toEqual(['u1']);
    expect(r.lines[0]!.offset).toBe(0);
    expect(t.offset).toBe(Buffer.byteLength(whole));
    appendFileSync(path, line('u2').slice(5));
    expect(keys(t.poll().lines)).toEqual(['u2']);
  });

  it('skips api-request lines by their prefix, unparsable lines, and lines over the cap without reading them again', () => {
    const path = join(tmp(), 't.jsonl');
    writeFileSync(path, `{"type":"api-request","params":{"huge":true}}\n` + 'not json\n' + line('u1') + line('big', { pad: 'x'.repeat(5000) }) + line('u2'));
    const t = claudeTail(path, 0, 1000);
    expect(keys(t.poll().lines)).toEqual(['u1', 'u2']);
    // An unfinished line already over the cap is dropped and skipped to its end.
    appendFileSync(path, `{"uuid":"long","pad":"${'y'.repeat(3000)}`);
    expect(t.poll().lines).toEqual([]);
    appendFileSync(path, `"}\n` + line('u3'));
    expect(keys(t.poll().lines)).toEqual(['u3']);
  });

  it('a file rewritten (a new inode) resumes after the last key read, with no repeat; truncated in place too', () => {
    const path = join(tmp(), 't.jsonl');
    writeFileSync(path, line('u1') + line('u2') + line('u3'));
    const t = claudeTail(path);
    expect(keys(t.poll().lines)).toEqual(['u1', 'u2', 'u3']);
    // Rewritten with something dropped before the last line read, and one line more.
    replace(path, line('u2') + line('u3') + line('u4'));
    const r = t.poll();
    expect(r.rewritten).toBe('resumed');
    expect(keys(r.lines)).toEqual(['u4']);
    // Truncated in place below the offset, then written again.
    truncateSync(path, 0);
    appendFileSync(path, line('u4') + line('u5'));
    const r2 = t.poll();
    expect(r2.rewritten).toBe('resumed');
    expect(keys(r2.lines)).toEqual(['u5']);
  });

  it('a rewrite without the last key read says lost once the new file stops growing, and reads nothing', () => {
    const path = join(tmp(), 't.jsonl');
    writeFileSync(path, line('u1') + line('u2'));
    const t = claudeTail(path);
    t.poll();
    replace(path, line('v1') + line('v2') + line('v3'));
    // Not yet: the rewrite may be half done.
    expect(t.poll()).toEqual({ lines: [] });
    expect(t.poll()).toEqual({ lines: [], rewritten: 'lost' });
  });

  it('a rewrite seen half done (emptied, then partly written) goes on looking while the file grows, and resumes', () => {
    const path = join(tmp(), 't.jsonl');
    writeFileSync(path, line('u1') + line('u2') + line('u3'));
    const t = claudeTail(path);
    expect(keys(t.poll().lines)).toEqual(['u1', 'u2', 'u3']);
    truncateSync(path, 0);
    expect(t.poll()).toEqual({ lines: [] });
    appendFileSync(path, line('u1') + line('u2'));
    expect(t.poll()).toEqual({ lines: [] });
    appendFileSync(path, line('u3') + line('u4'));
    const r = t.poll();
    expect(r.rewritten).toBe('resumed');
    expect(keys(r.lines)).toEqual(['u4']);
  });

  it('a file rewritten in place to the same length or longer (no line end before the offset) is a rewrite, not read from the middle of a line', () => {
    const path = join(tmp(), 't.jsonl');
    writeFileSync(path, line('u1') + line('u2'));
    const t = claudeTail(path);
    expect(keys(t.poll().lines)).toEqual(['u1', 'u2']);
    // Same inode, the lines moved: the old offset falls inside a line.
    writeFileSync(path, line('u0', { pad: 'abc' }) + line('u1') + line('u2') + line('u3'));
    const r = t.poll();
    expect(r.rewritten).toBe('resumed');
    expect(keys(r.lines)).toEqual(['u3']);
  });

  it('opening a long file imports only the last turn and the latest plan', () => {
    const fixtureLines = readFileSync(fixture('typed-turn.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const turn = (n: number, plan: boolean) =>
      fixtureLines
        .filter((v) => plan || v.uuid !== 'a-0004')
        .map((v) => {
          const s = JSON.stringify(v).replaceAll('p-0001', `p-${n}`).replace(/"uuid":"([^"]+)"/, `"uuid":"$1-${n}"`).replaceAll('toolu_', `toolu_${n}_`);
          return s;
        })
        .join('\n');
    const path = join(tmp(), 't.jsonl');
    // 40 turns; the plan is written in turn 3 only; filler makes the window grow several times.
    const filler = JSON.stringify({ type: 'file-history-snapshot', snapshot: { pad: 'z'.repeat(4000) } });
    const parts: string[] = [];
    for (let n = 1; n <= 40; n++) parts.push(turn(n, n === 3), filler);
    writeFileSync(path, parts.join('\n') + '\n');
    const at = findOpening(path, { opensTurn: claudeOpensTurn, isPlan: claudeIsPlan, planHint: CLAUDE_PLAN_HINT, skipPrefixes: CLAUDE_SKIP_PREFIXES, window: 2048, planChunk: 4096 });
    expect(at.plan).toBeDefined();
    const p = new ClaudeTranscriptParser({ fileKey: 'fkfkfkfk' });
    const events: HarnessEvent[] = [...p.plan(at.plan!.value)];
    const t = claudeTail(path, at.start);
    for (const l of t.poll().lines) events.push(...p.line(l.value));
    const turns = events.filter((e) => e.body.t === 'turn.started').map((e) => (e.body as { turnId: string }).turnId);
    expect(turns).toEqual(['o:p-40']);
    expect(events[0]!.body).toMatchObject({ t: 'plan.updated', steps: [{ text: 'Fix the date parser', status: 'in_progress' }, { text: 'Run the tests again', status: 'pending' }] });
    expect(events.filter((e) => e.body.t === 'plan.updated')).toHaveLength(1);
    // The last turn of the last two, on request.
    const two = findOpening(path, { opensTurn: claudeOpensTurn, skipPrefixes: CLAUDE_SKIP_PREFIXES, turns: 2, window: 2048 });
    expect(two.start).toBeLessThan(at.start);
  });

  it('a followed transcript gives its turns, tools, answers and plan exactly once each, across a rewritten file', () => {
    const lines = readFileSync(fixture('typed-turn.jsonl'), 'utf8').split('\n').filter(Boolean);
    const path = join(tmp(), 't.jsonl');
    const p = new ClaudeTranscriptParser({ fileKey: 'fkfkfkfk' });
    const t = claudeTail(path);
    const events: HarnessEvent[] = [];
    const pump = () => {
      for (const l of t.poll().lines) events.push(...p.line(l.value));
    };
    writeFileSync(path, lines.slice(0, 11).join('\n') + '\n');
    pump();
    // The harness rewrites the file (same content, new inode) and goes on writing.
    replace(path, lines.slice(0, 11).join('\n') + '\n' + lines.slice(11, 15).join('\n') + '\n');
    pump();
    appendFileSync(path, lines.slice(15).join('\n') + '\n');
    pump();
    const once = (pred: (e: HarnessEvent) => boolean) => events.filter(pred).length;
    expect(once((e) => e.body.t === 'turn.started')).toBe(1);
    expect(once((e) => e.body.t === 'turn.completed')).toBe(1);
    expect(once((e) => e.body.t === 'item.started' && e.itemId === 'toolu_bash1')).toBe(1);
    expect(once((e) => e.body.t === 'item.completed' && e.itemId === 'toolu_bash1')).toBe(1);
    expect(once((e) => e.body.t === 'plan.updated')).toBe(1);
    expect(once((e) => e.body.t === 'text.snapshot' && e.body.final)).toBe(1);
    const ids = events.filter((e) => e.body.t === 'item.completed').map((e) => e.itemId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('verifyTail detects an in-place rewrite of the exact same byte length on the same inode', () => {
    const path = join(tmp(), 'agy.jsonl');
    const a = JSON.stringify({ step_index: 1, type: 'GENERIC', status: 'RUNNING', content: 'wait' }) + '\n';
    const b = JSON.stringify({ step_index: 1, type: 'GENERIC', status: 'DONE', content: 'wait123' }) + '\n';
    expect(Buffer.byteLength(a)).toBe(Buffer.byteLength(b));
    writeFileSync(path, a);
    const t = new JsonlTail(path, { keyOf: (v) => `${(v as { step_index?: number }).step_index}:${(v as { status?: string }).status}`, verifyTail: true });
    expect(t.poll().lines).toHaveLength(1);
    // Overwrite in place with exact same length and inode: first poll scans for old key, second reports lost.
    writeFileSync(path, b);
    expect(t.poll()).toEqual({ lines: [] });
    expect(t.poll()).toEqual({ lines: [], rewritten: 'lost' });
  });
});
