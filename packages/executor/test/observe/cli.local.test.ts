import { mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HarnessEvent } from '@agents-io/protocol';
import { observeCommand, pick, type ObserveCliOptions } from '../../src/observe/cli.js';
import { Discovery } from '../../src/observe/discover.js';
import { claudeDir, fixture, psText, tmp, type FakeProc } from './helpers.js';

/*
 * `aio-exec observe` as a person uses it (docs/design/observe-only §8.1): the table, picking one, and
 * `--follow` through a rewritten transcript, a `/clear`, the idle signal and the agent's exit. The
 * processes are a fake `ps`; the agent's liveness is injected.
 */

const T = 1_796_000_000;
const PID = 4001;
const S1 = '5b1e0c2a-1111-4c2d-9e3f-0a1b2c3d4e5f';
const S2 = '7d8e9f00-2222-4a1b-8c2d-3e4f5a6b7c8d-cleared';

const lines = (name: string) => readFileSync(fixture(name), 'utf8').split('\n').filter(Boolean);
const body = (text: string[]) => text.join('\n') + '\n';

function machine(procs: FakeProc[] = [{ pid: PID, ppid: 4000, startSec: T, command: 'claude' }]) {
  const base = tmp();
  const c = claudeDir(base);
  const app = join(base, 'app');
  mkdirSync(app);
  const state = { alive: true, procs: [{ pid: 4000, ppid: 1, startSec: T - 10, command: '-zsh' }, ...procs] };
  const opts = (extra: Partial<ObserveCliOptions> = {}): ObserveCliOptions => ({
    json: true,
    discover: { claudeConfigDirs: [c.dir], ps: () => psText(state.procs), uid: 501, home: base, cwdRoots: [base] },
    pace: { runningMs: 5, idleMs: 5, scanMs: 15 },
    alive: () => state.alive,
    ...extra,
  });
  return { base, c, app, state, opts };
}

/** Runs `--follow` in the background; `events` fills as it prints. */
function follow(o: ObserveCliOptions) {
  const out: string[] = [];
  const done = observeCommand({ ...o, out: (s) => void out.push(s) });
  const events = (): HarnessEvent[] =>
    out
      .join('')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as HarnessEvent);
  return { done, events };
}

async function until(what: string, pred: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const brief = (e: HarnessEvent): string => {
  const b = e.body;
  if (b.t === 'turn.started') return `turn.started ${b.turnId}`;
  if (b.t === 'turn.completed') return `turn.completed ${b.turnId} ${b.status}${b.error ? ` ${b.error.code}` : ''}`;
  if (b.t === 'item.started' || b.t === 'item.completed') return `${b.t} ${b.item.itemId}`;
  if (b.t === 'text.snapshot') return `text${b.final ? ' final' : ''}`;
  if (b.t === 'session.bound') return `bound ${b.nativeId}`;
  if (b.t === 'notice') return `notice ${b.message}`;
  return b.t;
};

/** Writes a new file and renames it over `path`, as a rewrite does. */
function replace(path: string, text: string) {
  writeFileSync(path + '.new', text);
  renameSync(path + '.new', path);
}

describe('aio-exec observe (observe-only §8.1)', () => {
  const stops: (() => void)[] = [];
  afterEach(() => {
    for (const s of stops.splice(0)) s();
  });

  it('lists each terminal agent with its ref, where it runs and why it is unbound; says how many are outside cwdRoots', async () => {
    const m = machine([
      { pid: PID, ppid: 4000, startSec: T, command: 'claude' },
      { pid: 4002, ppid: 4000, startSec: T + 1, command: 'claude' }, // no registry file
      { pid: 4003, ppid: 4000, startSec: T + 2, command: 'claude' }, // outside the roots
    ]);
    m.c.registry(PID, { sessionId: S1, cwd: m.app, procStartSec: T, status: 'busy' });
    m.c.registry(4003, { sessionId: 'elsewhere-1', cwd: '/elsewhere', procStartSec: T + 2 });
    m.c.transcript(m.app, S1, lines('typed-turn.jsonl').map((l) => JSON.parse(l)));
    const out: string[] = [];
    expect(await observeCommand({ ...m.opts({ json: false }), out: (s) => void out.push(s) })).toBe(0);
    const text = out.join('');
    const [head, ...rows] = text.split('\n');
    expect(head).toMatch(/^ {2}ref +harness +where +cwd +started +state +input +bound$/);
    expect(rows[0]).toMatch(/^ {2}d_[a-z2-7]{10} +claude +- +~\/app +.+? +running +none +yes$/);
    expect(rows[1]).toMatch(/^ {2}d_[a-z2-7]{10} +claude +- +- +.+? +unknown +none +no {2}\(no registry file in ~\/claude /);
    expect(text).toContain("1 more outside this executor's cwdRoots is not shown\n");
    expect(text).toContain('follow one: aio exec observe --follow <ref>');
  });

  it('picks one by ref, conversation id or a prefix of either; refuses an ambiguous prefix, a list position, an unknown name and an unbound agent (exit 1, with its reason)', async () => {
    const m = machine([
      { pid: PID, ppid: 4000, startSec: T, command: 'claude' },
      { pid: 4002, ppid: 4000, startSec: T + 1, command: 'claude' },
      { pid: 4004, ppid: 4000, startSec: T + 3, command: 'claude' },
    ]);
    const S3 = '5b1e0c2a-3333-4c2d-9e3f-0a1b2c3d4e5f';
    m.c.registry(PID, { sessionId: S1, cwd: m.app, procStartSec: T });
    m.c.registry(4004, { sessionId: S3, cwd: m.app, procStartSec: T + 3 });
    m.c.transcript(m.app, S1, [{ type: 'user', message: { content: 'hi' }, uuid: 'u1' }]);
    m.c.transcript(m.app, S3, [{ type: 'user', message: { content: 'hi' }, uuid: 'u3' }]);
    const list = await new Discovery(m.opts().discover).scan();
    const [one, unbound, three] = list;
    expect(pick(list, one!.entry.ref)).toBe(one);
    expect(pick(list, one!.entry.ref.slice(0, 6))).toBe(one);
    expect(pick(list, S3)).toBe(three);
    expect(pick(list, '5b1e0c2a-3')).toBe(three);
    expect(pick(list, '5b1e0c')).toBe('"5b1e0c" names 2 terminal agents; give more of its ref');
    expect(pick(list, '2')).toMatch(/^give the ref/);
    expect(pick(list, 'd_')).toMatch(/^no terminal agent "d_" here now/);
    const err: string[] = [];
    expect(await observeCommand({ ...m.opts({ follow: unbound!.entry.ref }), out: () => {}, err: (s) => void err.push(s) })).toBe(1);
    expect(err.join('')).toMatch(new RegExp(`^aio exec observe: ${unbound!.entry.ref} is not bound to a conversation: no registry file in `));
  });

  it('follows through a rewrite whose last line is gone (emptied and written again): each turn, tool, answer and usage is printed once, the turn ends once', async () => {
    const m = machine();
    m.c.registry(PID, { sessionId: S1, cwd: m.app, procStartSec: T, status: 'busy' });
    const path = m.c.transcript(m.app, S1, []);
    const all = lines('typed-turn.jsonl');
    writeFileSync(path, body(all.slice(0, 11))); // the turn is open, its command running
    const f = follow(m.opts({ follow: S1 }));
    stops.push(() => (m.state.alive = false));
    await until('the command', () => f.events().some((e) => brief(e) === 'item.started toolu_bash1'));
    // Rewritten without the last line read (a rewrite seen half done), then whole again and finished.
    replace(path, body(all.slice(0, 5)));
    await until('the rewrite notice', () => f.events().some((e) => brief(e).startsWith('notice the transcript was rewritten')));
    replace(path, body(all));
    await until('the turn end', () => f.events().some((e) => e.body.t === 'turn.completed'));
    m.state.alive = false;
    expect(await f.done).toBe(0);
    const seq = f.events().map(brief);
    const count = (s: string) => seq.filter((x) => x === s).length;
    expect(count('turn.started o:p-0001')).toBe(1);
    expect(seq.filter((x) => x.startsWith('turn.completed'))).toEqual(['turn.completed o:p-0001 completed']);
    expect(count('item.started toolu_bash1')).toBe(1);
    expect(count('item.completed toolu_bash1')).toBe(1);
    expect(count('item.completed user:u-0001:0')).toBe(1);
    expect(count('text final')).toBe(1);
    expect(count('usage')).toBe(1);
    expect(count('plan.updated')).toBe(1);
    // It ended where the transcript ends it, not when the rewrite was read again.
    expect(seq.slice(-4)).toEqual(['text final', 'usage', 'turn.completed o:p-0001 completed', 'notice the terminal agent exited']);
    expect(f.events().find((e) => e.body.t === 'turn.completed')!.body).toMatchObject({ usage: { durationMs: 6200 } });
  });

  it('a /clear in the same terminal ends the open turn (interrupted conversation_cleared) and follows the new conversation from its start; on exit the remaining lines are read first, then the open turn ends ambiguous', async () => {
    const m = machine();
    m.c.registry(PID, { sessionId: S1, cwd: m.app, procStartSec: T, status: 'busy' });
    const path = m.c.transcript(m.app, S1, []);
    writeFileSync(path, body(lines('typed-turn.jsonl').slice(0, 11)));
    const f = follow(m.opts({ follow: S1 }));
    stops.push(() => (m.state.alive = false));
    await until('the command', () => f.events().some((e) => brief(e) === 'item.started toolu_bash1'));
    const older = lines('older.jsonl');
    const next = m.c.transcript(m.app, S2, []);
    writeFileSync(next, body(older.slice(0, 3)));
    m.c.registry(PID, { sessionId: S2, cwd: m.app, procStartSec: T, status: 'busy' });
    await until('the new conversation', () => f.events().some((e) => brief(e) === 'turn.started o:p-0401'));
    // The agent writes its next turn and exits at once.
    appendFileSync(next, body(older.slice(3, 5)));
    m.state.alive = false;
    expect(await f.done).toBe(0);
    const seq = f.events().map(brief);
    const at = (s: string) => seq.indexOf(s);
    expect(at('turn.completed o:p-0001 interrupted conversation_cleared')).toBeGreaterThan(at('item.started toolu_bash1'));
    expect(at(`bound ${S2}`)).toBeGreaterThan(at('turn.completed o:p-0001 interrupted conversation_cleared'));
    expect(seq.slice(at(`bound ${S2}`))).toEqual([
      `bound ${S2}`,
      'turn.started o:p-0401',
      'item.completed user:u-0401:0',
      'text',
      'text final',
      'usage',
      'turn.completed o:p-0401 completed',
      'turn.started o:p-0402',
      'item.completed user:u-0402:0',
      'item.started toolu_g1',
      'item.completed toolu_g1',
      'usage',
      'turn.completed o:p-0402 ambiguous process_exited',
      'notice the terminal agent exited',
    ]);
  });

  it('without turn_duration (older format), the turn ends when the registry says idle; the text output labels the person and the wake-ups', async () => {
    const m = machine();
    const reg = { sessionId: S1, cwd: m.app, procStartSec: T, status: 'busy' };
    m.c.registry(PID, reg);
    const path = m.c.transcript(m.app, S1, []);
    writeFileSync(path, body(lines('older.jsonl')));
    const f = follow(m.opts({ follow: S1 }));
    stops.push(() => (m.state.alive = false));
    await until('the last turn', () => f.events().some((e) => brief(e) === 'item.completed toolu_g1'));
    await new Promise((r) => setTimeout(r, 60)); // several scans while busy
    expect(f.events().some((e) => e.body.t === 'turn.completed')).toBe(false);
    m.c.registry(PID, { ...reg, status: 'idle' });
    await until('the idle end', () => f.events().some((e) => brief(e) === 'turn.completed o:p-0402 completed'));
    m.state.alive = false;
    await f.done;

    const text: string[] = [];
    const t = machine();
    t.c.registry(PID, { sessionId: S1, cwd: t.app, procStartSec: T });
    writeFileSync(t.c.transcript(t.app, S1, []), body(lines('queued-background.jsonl')));
    t.state.alive = false;
    expect(await observeCommand({ ...t.opts({ follow: S1, json: false }), out: (s) => void text.push(s) })).toBe(0);
    const printed = text.join('');
    expect(printed).toContain('  woken by: a message from another agent\n');
    expect(printed).not.toContain('you: a message from another agent');
    expect(printed.endsWith('── the terminal agent exited\n')).toBe(true);
  });
});
