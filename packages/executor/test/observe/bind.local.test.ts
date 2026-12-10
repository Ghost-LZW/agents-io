import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Binder, type BindCandidate, type BindFiles, type BindProc, type Binding } from '../../src/observe/bind.js';
import { ancestry, argvSessionId, Discovery, harnessOf, isAgentsIo, ownersMatch, parsePs, parseUtcStart, procStartMatches, readLinuxProcStartTicks, type PsRow } from '../../src/observe/discover.js';
import { claudeDir, lstart, psText, tmp, type FakeProc } from './helpers.js';
import type { HerdrExec } from '../../src/observe/herdr.js';

const T = 1_796_000_000; // a process start, epoch seconds
const CWD = '/home/dev/src/app';

/** Fake files: explicit ids → path, candidates per cwd. */
function files(found: Record<string, string>, cands: BindCandidate[] = [], gone: string[] = []): BindFiles {
  return {
    find: (_p, id) => found[id],
    exists: (path) => !gone.includes(path),
    candidates: (p) => cands.filter((c) => c.path.startsWith(`/t/${p.cwd}/`)),
  };
}
const proc = (n: number, extra: Partial<BindProc> = {}): BindProc => ({ owner: `pid:${n}:${T + n}`, kind: 'claude-code', startSec: T + n, cwd: CWD, ...extra });
const cand = (id: string, birth: number, extra: Partial<BindCandidate> = {}): BindCandidate => ({ path: `/t/${CWD}/${id}.jsonl`, nativeId: id, birthSec: birth, mtimeSec: birth + 60, ...extra });
const view = (b: Binding | undefined) => (!b ? 'none' : !b.listed ? `hidden: ${b.reason}` : b.bound ? `bound ${b.nativeId}` : `unbound${b.nativeId ? ` ${b.nativeId}` : ''}: ${b.note}`);

describe('binding (observe-only §3.3, Claude cases)', () => {
  it('the registry id wins over a newer file in the same folder and over argv', () => {
    const b = new Binder();
    const r = b.round([proc(1, { explicitId: 'A', argvId: 'B' })], files({ A: '/t/A.jsonl', B: '/t/B.jsonl' }, [cand('C', T + 30)]));
    expect(view(r.get(proc(1).owner))).toBe('bound A');
  });

  it('an explicit id with no file yet stays unbound and is never a candidate for another process', () => {
    const b = new Binder();
    const p1 = proc(1, { explicitId: 'X' });
    const p2 = proc(2, { cwd: '/home/dev/other' });
    const c = { ...cand('X', T + 3), path: `/t//home/dev/other/X.jsonl` };
    const r = b.round([p1, p2], files({}, [c]));
    expect(view(r.get(p1.owner))).toBe('unbound X: starting: no transcript yet');
    expect(view(r.get(p2.owner))).toBe('unbound: no conversation of its own yet');
  });

  it('one process, one candidate born with it: bound; it stays bound (sticky) while the file exists', () => {
    const b = new Binder();
    const p = proc(1);
    const r = b.round([p], files({}, [cand('K', T + 3)]));
    expect(view(r.get(p.owner))).toBe('bound K');
    expect(view(b.round([p], files({}, [])).get(p.owner))).toBe('bound K');
    // The file is gone: unbound, and the path is retired.
    expect(view(b.round([p], files({}, [], [cand('K', 0).path])).get(p.owner))).toBe('unbound: no conversation of its own yet');
    expect(b.claims.get(cand('K', 0).path)).toBe('');
  });

  it('two processes in one cwd started together: both unbound, with a reason', () => {
    const b = new Binder();
    const r = b.round([proc(1), proc(2)], files({}, [cand('K', T + 3)]));
    expect(view(r.get(proc(1).owner))).toBe(`unbound: 2 agents in ${CWD} started within 5 s: can't tell them apart`);
    expect(view(r.get(proc(2).owner))).toBe(`unbound: 2 agents in ${CWD} started within 5 s: can't tell them apart`);
    // Two candidates for one process and no other process there: the one written last.
    expect(view(new Binder().round([proc(1)], files({}, [cand('K', T + 3), cand('L', T + 4)])).get(proc(1).owner))).toBe('bound L');
    // Written in the same second: can't tell them apart, and the choices are said (the last written first).
    const tie = new Binder().round([proc(1)], files({}, [cand('K', T + 3, { mtimeSec: T + 90 }), cand('L', T + 9, { mtimeSec: T + 90 })])).get(proc(1).owner);
    expect(view(tie)).toBe(`unbound: 2 conversations in ${CWD} could be its: can't tell them apart`);
    expect(tie).toMatchObject({ candidates: [{ nativeId: 'L', lastAt: Math.floor((T + 90) / 60) * 60_000 }, { nativeId: 'K', lastAt: Math.floor((T + 90) / 60) * 60_000 }] });
  });

  it('a process with an explicit id but no file counts as a rival; one bound to its own file does not', () => {
    const r = new Binder().round([proc(1), proc(2, { explicitId: 'Z' })], files({}, [cand('K', T + 3)]));
    expect(view(r.get(proc(1).owner))).toMatch(/^unbound: 2 agents/);
    const r2 = new Binder().round([proc(1), proc(2, { explicitId: 'Z' })], files({ Z: '/t/Z.jsonl' }, [cand('K', T + 3)]));
    expect(view(r2.get(proc(1).owner))).toBe('bound K');
  });

  it('candidates: empty, side chains, SDK runs, older than the process, or not written since it started are never taken', () => {
    const cases: [BindCandidate, string][] = [
      [cand('E', T + 3, { empty: true }), 'empty'],
      [cand('S', T + 3, { sidechain: true }), 'side chain'],
      [cand('N', T + 3, { notOurs: true }), 'sdk'],
      [cand('O', T - 100), 'born before'],
      [cand('M', T + 3, { mtimeSec: T }), 'not written since'],
    ];
    for (const [c, why] of cases) expect(view(new Binder().round([proc(1)], files({}, [c])).get(proc(1).owner)), why).toBe('unbound: no conversation of its own yet');
    // A conversation that started long after the process (a /new, a /resume, a startup prompt): its, when no other process there could have it.
    expect(view(new Binder().round([proc(1)], files({}, [cand('L', T + 600)])).get(proc(1).owner))).toBe('bound L');
    // With another one there: whose it is can't be told.
    expect(view(new Binder().round([proc(1), proc(2, { cwd: CWD })], files({}, [cand('L', T + 600)])).get(proc(1).owner))).toBe("unbound: its conversation did not start with it: can't tell whose it is");
  });

  it('/clear re-binds in place: the new id is bound, the old path retired and never guessed again', () => {
    const b = new Binder();
    const p = proc(1, { explicitId: 'A' });
    b.round([p], files({ A: `/t/${CWD}/A.jsonl` }));
    const r = b.round([{ ...p, explicitId: 'B' }], files({ A: `/t/${CWD}/A.jsonl`, B: `/t/${CWD}/B.jsonl` }));
    expect(view(r.get(p.owner))).toBe('bound B');
    expect(b.claims.get(`/t/${CWD}/A.jsonl`)).toBe('');
    // A new process in that cwd: the retired file is no candidate.
    const q = { ...proc(2), startSec: T - 10 };
    expect(view(b.round([{ ...p, explicitId: 'B' }, q], files({ B: `/t/${CWD}/B.jsonl` }, [cand('A', T - 8)])).get(q.owner))).toBe('unbound: no conversation of its own yet');
  });

  it('pid reuse is a new process: the old one is gone, its path retired', () => {
    const b = new Binder();
    const old = proc(1);
    b.round([old], files({}, [cand('K', T + 3)]));
    const reused: BindProc = { ...old, owner: `pid:1:${T + 900}`, startSec: T + 900 };
    expect(view(b.round([reused], files({}, [cand('K', T + 3)])).get(reused.owner))).toBe('unbound: no conversation of its own yet');
    expect(b.claims.get(cand('K', 0).path)).toBe('');
    expect(b.bound.has(old.owner)).toBe(false);
  });

  it('a second process on the same conversation is listed unbound, never given the same file', () => {
    const b = new Binder();
    const r = b.round([proc(1, { explicitId: 'A' }), proc(2, { explicitId: 'A' })], files({ A: '/t/A.jsonl' }));
    expect(view(r.get(proc(1).owner))).toBe('bound A');
    expect(view(r.get(proc(2).owner))).toBe('unbound A: the same conversation is open in another terminal');
  });

  it('two live processes on one id: the one started first has it, whatever order they are listed in', () => {
    const first = proc(1, { explicitId: 'A' });
    const later = proc(2, { explicitId: 'A' });
    for (const order of [[first, later], [later, first]]) {
      const r = new Binder().round(order, files({ A: '/t/A.jsonl' }));
      expect([view(r.get(first.owner)), view(r.get(later.owner))]).toEqual(['bound A', 'unbound A: the same conversation is open in another terminal']);
    }
  });

  it('a live registry file without a usable id is final too: unbound with its note, never guessed', () => {
    const p = proc(1, { blocked: 'its registry file names no session id' });
    const r = new Binder().round([p], files({}, [cand('K', T + 3)]));
    expect(view(r.get(p.owner))).toBe('unbound: its registry file names no session id');
    expect(new Binder().round([p], files({}, [cand('K', T + 3)])).get(p.owner)).toMatchObject({ bound: false });
  });

  it('a process left out of the list (cwd outside the roots) keeps its id reserved and its file claimed', () => {
    const b = new Binder();
    const away = proc(1, { explicitId: 'A', unlisted: 'its working directory is outside cwdRoots' });
    const here = proc(2, { cwd: '/home/dev/other' });
    const fs = files({ A: '/t//home/dev/other/A.jsonl' }, [{ ...cand('A', T + 3), path: '/t//home/dev/other/A.jsonl' }]);
    const r = b.round([away, here], fs);
    expect(view(r.get(away.owner))).toBe('hidden: its working directory is outside cwdRoots');
    expect(view(r.get(here.owner))).toBe('unbound: no conversation of its own yet');
  });

  it('agents-io descendants and SDK sessions are never listed, even with --resume in argv; their ids stay reserved', () => {
    const b = new Binder();
    const driven = proc(1, { explicitId: 'D', argvId: 'D', agentsIo: true });
    const sdk = proc(2, { explicitId: 'S', notOurs: 'started by entrypoint sdk-ts' });
    const other = proc(3, { cwd: '/x' });
    const r = b.round([driven, sdk, other], files({ D: '/t/D.jsonl' }, [{ ...cand('D', T + 4), path: '/t//x/D.jsonl' }]));
    expect(view(r.get(driven.owner))).toBe('hidden: agents-io runs it');
    expect(view(r.get(sdk.owner))).toBe('hidden: started by entrypoint sdk-ts');
    expect(view(r.get(other.owner))).toBe('unbound: no conversation of its own yet');
  });

  it('excluded ids are not listed, unless a person resumed it by hand (argv names it, no agents-io ancestor)', () => {
    const b = new Binder();
    const quiet = proc(1, { explicitId: 'E' });
    const resumed = proc(2, { explicitId: 'F', argvId: 'F' });
    const r = b.round([quiet, resumed], files({ E: '/t/E.jsonl', F: '/t/F.jsonl' }), ['claude-code:E', 'claude-code:F']);
    expect(view(r.get(quiet.owner))).toBe('hidden: agents-io drives this session');
    expect(view(r.get(resumed.owner))).toBe('bound F');
  });

  it('once explicitly bound, losing explicit evidence drops sticky and refuses to guess among directory candidates unless evidenceUnavailable', () => {
    const b = new Binder();
    const p = proc(1, { explicitId: 'A' });
    const fA = `/t/${CWD}/A.jsonl`;
    const fB = `/t/${CWD}/B.jsonl`;
    const cands = [cand('A', T + 2), cand('B', T + 3)];
    expect(view(b.round([p], files({ A: fA, B: fB }, cands)).get(p.owner))).toBe('bound A');

    // Transient evidence failure keeps sticky binding while transcript exists.
    const transient = b.round([proc(1, { evidenceUnavailable: true })], files({ A: fA, B: fB }, cands));
    expect(view(transient.get(p.owner))).toBe('bound A');

    // Confirmed loss of explicit evidence (e.g. closed FD, cleared registry, cleared herdr session): drops A and NEVER guesses B!
    const lost = b.round([proc(1)], files({ A: fA, B: fB }, cands));
    expect(view(lost.get(p.owner))).toBe('unbound: its previous conversation ended or was cleared: waiting for the process to prove its new conversation');

    // New explicit id B binds cleanly.
    const rebound = b.round([proc(1, { explicitId: 'B' })], files({ A: fA, B: fB }, cands));
    expect(view(rebound.get(p.owner))).toBe('bound B');
  });

  it('non-explicit guess() binding drops when a newer unclaimed transcript appears in the same cwd and never guesses the new one', () => {
    const b = new Binder();
    const p = proc(1);
    const k = cand('K', T + 2, { mtimeSec: T + 10 });
    expect(view(b.round([p], files({}, [k])).get(p.owner))).toBe('bound K');

    // A newer non-empty unclaimed transcript L appears in the same cwd -> K drops and L is NOT guessed.
    const l = cand('L', T + 20, { mtimeSec: T + 30 });
    const dropped = b.round([p], files({}, [k, l]));
    expect(view(dropped.get(p.owner))).toBe('unbound: its previous conversation ended or was cleared: waiting for the process to prove its new conversation');

    // Subsequent round without explicit id still refuses to guess L.
    const stillUnbound = b.round([p], files({}, [k, l]));
    expect(view(stillUnbound.get(p.owner))).toBe('unbound: its previous conversation ended or was cleared: waiting for the process to prove its new conversation');
  });

  it('the claim table outlives a restart: a live process keeps the conversation it had, and one another process had is not a candidate again', () => {
    // p1 (Codex, no id of its own) took K by guess; p2 in the same folder had L, written later, then exited.
    const p1 = proc(1, { kind: 'codex' });
    const p2 = proc(50, { kind: 'codex' });
    const k = cand('K', T + 3, { mtimeSec: T + 100 });
    const l = cand('L', T + 52, { mtimeSec: T + 200 });
    const before = new Binder();
    expect(view(before.round([p1], files({}, [k])).get(p1.owner))).toBe('bound K');
    // L was born with p2: p2's start, not p1's next conversation, so p1 keeps K.
    const both = before.round([p1, p2], files({}, [k, l]));
    expect(view(both.get(p1.owner))).toBe('bound K');
    expect(view(both.get(p2.owner))).toBe('bound L');
    before.round([p1], files({}, [k, l]));
    const saved = JSON.parse(JSON.stringify(before.state()));

    // Without the table (the executor restarted): K and L both fit p1 and no other process is there, so the one
    // written last (rule 3), L: the table is what keeps K.
    expect(view(new Binder().round([p1], files({}, [k, l])).get(p1.owner))).toBe('bound L');

    // With it: p1 keeps K; L stays nobody's.
    const after = new Binder();
    expect(after.restore(saved)).toBe(true);
    expect(view(after.round([p1], files({}, [k, l])).get(p1.owner))).toBe('bound K');
    expect(after.claims.get(l.path)).toBe('');

    // A process gone while it was down: its paths are retired at the first round.
    const gone = new Binder();
    gone.restore(saved);
    gone.round([p2], files({}, [k, l]));
    expect(gone.claims.get(k.path)).toBe('');
    expect(gone.bound.has(p1.owner)).toBe(false);
  });

  it('a saved claim table keeps every live claim and only the latest retired paths; anything else is not taken', () => {
    const b = new Binder();
    const p = proc(1);
    b.round([p], files({}, [cand('K', T + 3)]));
    for (let i = 0; i < 5; i++) b.claims.set(`/t/old-${i}.jsonl`, '');
    const st = b.state(2);
    expect(st.claims).toEqual([['/t/old-3.jsonl', ''], ['/t/old-4.jsonl', ''], [cand('K', 0).path, p.owner]]);
    expect(st.bound).toEqual([[p.owner, { kind: 'claude-code', nativeId: 'K', path: cand('K', 0).path, explicit: false }]]);
    for (const bad of [undefined, null, 'x', { v: 2 }, { ...st, hadBound: [1] }, { ...st, claims: 'x' }]) {
      const fresh = new Binder();
      expect(fresh.restore(bad)).toBe(false);
      expect(fresh.claims.size).toBe(0);
    }
    // A binding whose path is not claimed for its owner is not taken.
    const odd = new Binder();
    expect(odd.restore({ ...st, claims: [] })).toBe(true);
    expect(odd.bound.size).toBe(0);
  });
});

describe('discovery (observe-only §3.1, §3.2)', () => {
  const tz = process.env.TZ;
  afterEach(() => {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  });

  it('reads ps start times and the registry procStart as UTC, whatever TZ the observer runs under', () => {
    process.env.TZ = 'Asia/Tokyo';
    expect(parseUtcStart('Thu Dec  3 14:01:38 2026')).toBe(Date.UTC(2026, 11, 3, 14, 1, 38) / 1000);
    expect(parseUtcStart(lstart(T))).toBe(T);
    const rows = parsePs(psText([{ pid: 42, ppid: 1, startSec: T, command: 'claude --model x' }, { pid: 43, ppid: 1, tty: null, startSec: T, command: 'claude -p hi' }]));
    expect(rows).toEqual([
      { pid: 42, ppid: 1, tty: 'ttys001', startSec: T, command: 'claude --model x' },
      { pid: 43, ppid: 1, tty: null, startSec: T, command: 'claude -p hi' },
    ]);
  });

  it('argv gives a session id hint only for the session flags; values that look like paths or options are refused', () => {
    expect(argvSessionId('claude --resume abc-123')).toBe('abc-123');
    expect(argvSessionId('claude --session-id=abc')).toBe('abc');
    expect(argvSessionId('claude -r abc')).toBe('abc');
    expect(argvSessionId('claude --resume --verbose')).toBeUndefined();
    expect(argvSessionId('claude --resume ../x')).toBeUndefined();
    expect(argvSessionId('claude --continue')).toBeUndefined();
    // Codex resume forms (including flags before/after resume, rejecting --last and the word `resume` inside prompts).
    expect(argvSessionId('codex resume 01000000-0000-7000-8000-000000000001', 'codex')).toBe('01000000-0000-7000-8000-000000000001');
    expect(argvSessionId('codex --yolo resume -m sample-model 01000000-0000-7000-8000-000000000002', 'codex')).toBe('01000000-0000-7000-8000-000000000002');
    expect(argvSessionId('codex resume --enable flag-x 01000000-0000-7000-8000-000000000003', 'codex')).toBe('01000000-0000-7000-8000-000000000003');
    expect(argvSessionId('codex please resume fix-login', 'codex')).toBeUndefined();
    expect(argvSessionId('codex -m sample-model "help me resume task-1"', 'codex')).toBeUndefined();
    expect(argvSessionId('codex resume --last', 'codex')).toBeUndefined();
    expect(argvSessionId('codex resume --last follow-up', 'codex')).toBeUndefined();
  });

  it('where it runs: the first multiplexer and the first terminal up the chain; an agents-io ancestor', () => {
    const rows: PsRow[] = parsePs(
      psText([
        { pid: 1, ppid: 0, startSec: T, command: '/sbin/launchd' },
        { pid: 10, ppid: 1, startSec: T, command: '/Applications/Ghostty.app/Contents/MacOS/ghostty' },
        { pid: 11, ppid: 10, startSec: T, command: '/usr/bin/login -flp dev' },
        { pid: 12, ppid: 11, startSec: T, command: '-zsh' },
        { pid: 13, ppid: 12, startSec: T, command: 'herdr' },
        { pid: 14, ppid: 13, startSec: T, command: '-zsh' },
        { pid: 15, ppid: 14, startSec: T, command: 'claude' },
        { pid: 20, ppid: 1, startSec: T, command: 'sshd: dev@pts/0' },
        { pid: 21, ppid: 20, startSec: T, command: '-bash' },
        { pid: 22, ppid: 21, startSec: T, command: 'claude --resume abc' },
        { pid: 30, ppid: 1, startSec: T, command: 'node /opt/agents-io/packages/executor/dist/main.js run' },
        { pid: 31, ppid: 30, startSec: T, command: 'claude --resume abc' },
      ]),
    );
    const by = new Map(rows.map((r) => [r.pid, r]));
    expect(ancestry(by.get(15)!, by)).toEqual({ agentsIo: false, where: { mux: 'herdr', terminal: 'Ghostty' }, parentSame: false });
    expect(ancestry(by.get(22)!, by)).toEqual({ agentsIo: false, where: { mux: 'none', terminal: 'ssh' }, parentSame: false });
    expect(ancestry(by.get(31)!, by).agentsIo).toBe(true);
    // agents-io run from a checkout, relative or with runtime options before the script.
    for (const cmd of ['node packages/daemon/dist/cli.js tui', 'node -r ./trace.cjs /src/agents-io/packages/daemon/dist/cli.js tui', 'node --import tsx packages/daemon/src/cli.ts tui', 'tsx packages/executor/src/main.ts run']) {
      expect(isAgentsIo(cmd), cmd).toBe(true);
    }
    expect(isAgentsIo('node --import tsx ./scripts/other.ts')).toBe(false);
    expect(harnessOf('node --max-old-space-size=4096 /opt/claude-code/node_modules/@anthropic-ai/claude-code/cli.js')).toBe('claude-code');
  });

  it('lists hand-started Claude Code bound by its registry; stale registry files, no tty, inner processes, SDK runs and agents-io children are not explicit or not listed', async () => {
    const base = tmp();
    const c = claudeDir(base);
    const app = join(base, 'app');
    const fakes: FakeProc[] = [
      { pid: 100, ppid: 1, startSec: T, command: '-zsh' },
      { pid: 101, ppid: 100, startSec: T + 1, command: 'claude' }, // live registry: bound
      { pid: 102, ppid: 101, startSec: T + 2, tty: null, command: 'claude bg-spare' }, // no tty
      { pid: 103, ppid: 101, startSec: T + 2, command: 'claude --bg-pty-host' }, // inner: parent is claude
      { pid: 104, ppid: 100, startSec: T + 5, command: 'claude' }, // stale registry (start differs)
      { pid: 105, ppid: 100, startSec: T + 6, command: 'claude' }, // SDK entrypoint
      { pid: 106, ppid: 107, startSec: T + 7, command: 'claude --resume s-6' }, // under aio
      { pid: 107, ppid: 1, startSec: T, command: 'aio tui' },
      { pid: 108, ppid: 100, startSec: T + 8, command: 'claude' }, // no registry at all
      { pid: 109, ppid: 100, startSec: T + 9, command: 'claude' }, // cwd outside the roots
    ];
    c.registry(101, { sessionId: 's-1', cwd: app, procStartSec: T + 1, status: 'busy' });
    c.registry(104, { sessionId: 's-4', cwd: app, procStartSec: T + 300 });
    c.registry(105, { sessionId: 's-5', cwd: app, procStartSec: T + 6, entrypoint: 'sdk-ts' });
    c.registry(106, { sessionId: 's-6', cwd: app, procStartSec: T + 7 });
    c.registry(109, { sessionId: 's-9', cwd: '/elsewhere', procStartSec: T + 9 });
    c.transcript(app, 's-1', [{ type: 'user', message: { content: 'hi' }, uuid: 'u1' }]);
    const d = new Discovery({ claudeConfigDirs: [c.dir], ps: () => psText(fakes), home: base, cwdRoots: [base] });
    const list = await d.scan();
    expect(list.map((l) => [l.pid, l.entry.bound, l.entry.nativeId ?? '-', l.entry.state, l.entry.note ?? ''])).toEqual([
      [101, true, 's-1', 'running', ''],
      [104, false, '-', 'unknown', "its registry file is from another process (stale): can't tell which conversation is its"],
      [108, false, '-', 'unknown', expect.stringMatching(/^no registry file in ~\/claude \(started with another CLAUDE_CONFIG_DIR\? give aio exec the same one; or Claude Code before 2\.1\)/)],
    ]);
    // 109 is left out (its cwd is outside the roots), and counted.
    expect(d.outside).toBe(1);
    expect(list[0]!.entry).toMatchObject({ harness: 'observe-claude', kind: 'claude-code', cwd: '~/app', input: 'none', live: true, startedAt: (T + 1) * 1000 });
    expect(list[0]!.entry.ref).toMatch(/^d_[a-z2-7]{10}$/);
    // The ref is stable across scans while the process lives.
    expect((await d.scan())[0]!.entry.ref).toBe(list[0]!.entry.ref);
  });

  it('with several config dirs, the registry file whose start matches wins over a stale one in an earlier dir; a live one without an id is not guessed', async () => {
    const base = tmp();
    const old = claudeDir(join(base, 'a'));
    const cur = claudeDir(join(base, 'b'));
    const app = join(base, 'app');
    const fakes: FakeProc[] = [
      { pid: 100, ppid: 1, startSec: T, command: '-zsh' },
      { pid: 201, ppid: 100, startSec: T + 1, command: 'claude' },
      { pid: 202, ppid: 100, startSec: T + 2, command: 'claude' },
    ];
    old.registry(201, { sessionId: 'crashed', cwd: app, procStartSec: T - 5000 }); // left by a crash, same pid
    cur.registry(201, { sessionId: 's-live', cwd: app, procStartSec: T + 1 });
    cur.transcript(app, 's-live', [{ type: 'user', message: { content: 'hi' }, uuid: 'u1' }]);
    const reg = cur.registry(202, { sessionId: 'x', cwd: app, procStartSec: T + 2 });
    writeFileSync(reg, JSON.stringify({ ...JSON.parse(readFileSync(reg, 'utf8')), sessionId: undefined }));
    cur.transcript(app, 'k-fits', [{ type: 'user', message: { content: 'hi' }, uuid: 'u2' }]); // would be a unique candidate for 202
    const list = await new Discovery({ claudeConfigDirs: [old.dir, cur.dir], ps: () => psText(fakes), home: base, cwdRoots: [base] }).scan();
    expect(list.map((l) => [l.pid, l.entry.bound, l.entry.nativeId ?? '-', l.entry.note ?? ''])).toEqual([
      [201, true, 's-live', ''],
      [202, false, '-', "its registry file names no session id: can't tell which conversation is its"],
    ]);
  });

  it('discovers agy in herdr via agent_session (with custom agyHomes), and keeps agy outside herdr or without a herdr id unbound without guessing', async () => {
    const base = tmp();
    const agyHome = join(base, 'agy-home');
    const app = join(base, 'app');
    mkdirSync(app, { recursive: true });
    const ID_OK = '11111111-2222-4333-8444-555555555555';
    const ID_START = '22222222-3333-4444-8555-666666666666';
    const logs = join(agyHome, 'brain', ID_OK, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, 'transcript.jsonl'), JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: '<USER_REQUEST>\nHello\n</USER_REQUEST>' }) + '\n');

    expect(harnessOf('agy --model model-a')).toBe('agy');
    expect(harnessOf('agy acp')).toBeUndefined();

    const fakes: FakeProc[] = [
      { pid: 10, ppid: 1, startSec: T - 100, command: 'herdr' },
      { pid: 20, ppid: 10, startSec: T - 90, command: '-zsh' },
      { pid: 21, ppid: 10, startSec: T - 90, command: '-zsh' },
      { pid: 22, ppid: 10, startSec: T - 90, command: '-zsh' },
      { pid: 30, ppid: 1, startSec: T - 80, command: '/Applications/iTerm.app/Contents/MacOS/iTerm2' },
      { pid: 31, ppid: 30, startSec: T - 70, command: '-zsh' },
      { pid: 201, ppid: 20, startSec: T + 1, command: 'agy --model model-a' }, // herdr + id + transcript: bound
      { pid: 202, ppid: 21, startSec: T + 2, command: 'agy' }, // herdr + id, transcript not yet written: starting
      { pid: 203, ppid: 22, startSec: T + 3, command: 'agy' }, // herdr, no agent_session id: unbound
      { pid: 204, ppid: 31, startSec: T + 4, command: 'agy' }, // outside herdr: unbound
      { pid: 205, ppid: 20, startSec: T + 5, command: 'agy acp' }, // non-interactive acp: ignored
    ];

    const herdrExec = async (_path: string, args: readonly string[]) => {
      if (args[0] === 'session' && args[1] === 'list') {
        return JSON.stringify({ sessions: [{ name: 'default', default: true, running: true }] });
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        return JSON.stringify({
          result: {
            agents: [
              { pane_id: 'w1:p1', terminal_id: 'term_1', revision: 1, agent: 'agy', agent_status: 'working', cwd: app, agent_session: { agent: 'agy', kind: 'id', source: 'herdr:antigravity_cli', value: ID_OK } },
              { pane_id: 'w1:p2', terminal_id: 'term_2', revision: 1, agent: 'agy', agent_status: 'idle', cwd: app, agent_session: { agent: 'agy', kind: 'id', source: 'herdr:antigravity_cli', value: ID_START } },
              { pane_id: 'w1:p3', terminal_id: 'term_3', revision: 1, agent: 'agy', agent_status: 'idle', cwd: app },
            ],
          },
        });
      }
      if (args[0] === 'pane' && args[1] === 'process-info') {
        const p = args[3];
        const shell = p === 'w1:p1' ? 20 : p === 'w1:p2' ? 21 : 22;
        return JSON.stringify({ result: { process_info: { shell_pid: shell } } });
      }
      return undefined;
    };

    const list = await new Discovery({ claudeConfigDirs: [], agyHomes: [agyHome], ps: () => psText(fakes), home: base, cwdRoots: [base], herdrExec }).scan();
    expect(list.map((l) => [l.pid, l.entry.harness, l.entry.kind, l.entry.bound, l.entry.nativeId ?? '-', l.entry.state, l.entry.input, l.entry.note ?? ''])).toEqual([
      [201, 'observe-agy', 'agy', true, ID_OK, 'running', 'none', ''],
      [202, 'observe-agy', 'agy', false, ID_START, 'idle', 'none', 'starting: no transcript yet'],
      [203, 'observe-agy', 'agy', false, '-', 'idle', 'none', expect.stringContaining('did not report a session id')],
      [204, 'observe-agy', 'agy', false, '-', 'unknown', 'none', expect.stringContaining('outside herdr')],
    ]);

    // With observe.input: 'pane', herdr agy panes report input: 'pane' while outside-herdr stays 'none'.
    const paneList = await new Discovery({ claudeConfigDirs: [], agyHomes: [agyHome], ps: () => psText(fakes), home: base, cwdRoots: [base], herdrExec, input: 'pane' }).scan();
    expect(paneList.map((l) => [l.pid, l.entry.input])).toEqual([
      [201, 'pane'],
      [202, 'pane'],
      [203, 'pane'],
      [204, 'none'],
    ]);
  });

  it('Codex disambiguation: binds by open rollout fd, resume argv, sole startup-matched session_meta active after later rollouts, or with no rival the rollout written last', async () => {
    const base = tmp();
    const codexHome = join(base, 'codex-home');
    const app = join(base, 'app');
    const app2 = join(base, 'app2');
    mkdirSync(app, { recursive: true });
    mkdirSync(app2, { recursive: true });
    const dayDir = join(codexHome, 'sessions', '2026', '12', '05');
    mkdirSync(dayDir, { recursive: true });
    const writeRollout = (name: string, id: string, cwd: string, metaSec: number, mtimeSec: number) => {
      const p = join(dayDir, name);
      const lines = [
        { timestamp: new Date((metaSec + 300) * 1000).toISOString(), type: 'session_meta', payload: { id, cwd, timestamp: new Date(metaSec * 1000).toISOString(), originator: 'codex-tui', thread_source: 'user' } },
        { timestamp: new Date((metaSec + 301) * 1000).toISOString(), type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
      ];
      writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
      utimesSync(p, new Date(mtimeSec * 1000), new Date(mtimeSec * 1000));
      return p;
    };

    const nowSec = Math.floor(Date.now() / 1000);
    const startA = nowSec - 7200;
    const idA1 = '01000000-0000-7000-8000-000000000011';
    const idA2 = '01000000-0000-7000-8000-000000000012';
    const idB1 = '01000000-0000-7000-8000-000000000021';
    const idB2 = '01000000-0000-7000-8000-000000000022';
    const idOpen = '01000000-0000-7000-8000-000000000031';

    // In `app`: idA1 started +1.4s after pid 301 and was updated strictly AFTER idA2 (which started 1h later and stopped).
    writeRollout(`rollout-a1-${idA1}.jsonl`, idA1, app, startA + 1.4, nowSec - 10);
    writeRollout(`rollout-a2-${idA2}.jsonl`, idA2, app, startA + 3600, nowSec - 600);

    // In `app2`: idB1 started +1s after pid 302, but idB2 (started 1h later) was modified more recently; no other
    // process there lacks an explicit id (303 holds its own), so 302 is in idB2 now (a /new), as sticky binding would follow.
    writeRollout(`rollout-b1-${idB1}.jsonl`, idB1, app2, startA + 1, nowSec - 1000);
    writeRollout(`rollout-b2-${idB2}.jsonl`, idB2, app2, startA + 3600, nowSec - 5);

    // For pid 303: holds idOpen open directly via openFiles (even with other rollouts in app2).
    const openFile = writeRollout(`rollout-open-${idOpen}.jsonl`, idOpen, app2, startA - 500, nowSec - 2);

    const fakes: FakeProc[] = [
      { pid: 10, ppid: 1, startSec: startA - 100, command: 'herdr' },
      { pid: 20, ppid: 10, startSec: startA - 90, command: '-zsh' },
      { pid: 21, ppid: 10, startSec: startA - 90, command: '-zsh' },
      { pid: 22, ppid: 10, startSec: startA - 90, command: '-zsh' },
      { pid: 301, ppid: 20, startSec: startA, command: 'codex' },
      { pid: 302, ppid: 21, startSec: startA, command: 'codex' },
      { pid: 303, ppid: 22, startSec: startA + 50, command: 'codex' },
    ];
    const herdrExec = async (_p: string, args: readonly string[]) => {
      if (args[0] === 'session' && args[1] === 'list') return JSON.stringify({ sessions: [{ name: 'default', default: true, running: true }] });
      if (args[0] === 'agent' && args[1] === 'list') {
        return JSON.stringify({
          result: {
            agents: [
              { pane_id: 'w1:p1', terminal_id: 't1', revision: 1, agent: 'codex', agent_status: 'idle', cwd: app },
              { pane_id: 'w1:p2', terminal_id: 't2', revision: 1, agent: 'codex', agent_status: 'idle', cwd: app2 },
              { pane_id: 'w1:p3', terminal_id: 't3', revision: 1, agent: 'codex', agent_status: 'idle', cwd: app2 },
            ],
          },
        });
      }
      if (args[0] === 'pane' && args[1] === 'process-info') {
        const pane = args[args.indexOf('--pane') + 1];
        const shell_pid = pane === 'w1:p1' ? 20 : pane === 'w1:p2' ? 21 : 22;
        return JSON.stringify({ result: { process_info: { shell_pid } } });
      }
      return undefined;
    };

    const list = await new Discovery({
      claudeConfigDirs: [],
      codexHomes: [codexHome],
      ps: () => psText(fakes),
      herdrExec,
      home: base,
      cwdRoots: [base],
      input: 'pane',
      now: () => nowSec * 1000,
      openFiles: (pid) => (pid === 303 ? { cwd: app2, files: [openFile] } : { cwd: pid === 301 ? app : app2, files: [] }),
    }).scan();

    const byPid = new Map(list.map((l) => [l.pid, l.entry]));
    expect(byPid.get(301)).toMatchObject({ bound: true, nativeId: idA1, input: 'pane' });
    expect(byPid.get(302)).toMatchObject({ bound: true, nativeId: idB2, input: 'pane' });
    expect(byPid.get(303)).toMatchObject({ bound: true, nativeId: idOpen, input: 'pane' });
  });

  it('Codex npm wrapper (node wrapper -> native child holding open rollout FD): binds from child FD, switches after /clear even with stale resume argv and multiple rollouts, and never guesses on 0 or >1 open FDs', async () => {
    const base = tmp();
    const codexHome = join(base, 'codex-home');
    const app = join(base, 'app');
    mkdirSync(app, { recursive: true });
    const dayDir = join(codexHome, 'sessions', '2026', '12', '08');
    mkdirSync(dayDir, { recursive: true });
    const oldId = '01000000-0000-7000-8000-000000000101';
    const newId = '01000000-0000-7000-8000-000000000102';
    const writeRollout = (id: string, sec: number) => {
      const p = join(dayDir, `rollout-${id}.jsonl`);
      writeFileSync(
        p,
        [
          JSON.stringify({ timestamp: new Date(sec * 1000).toISOString(), type: 'session_meta', payload: { id, cwd: app, timestamp: new Date(sec * 1000).toISOString(), originator: 'codex_cli_rs' } }),
          JSON.stringify({ timestamp: new Date((sec + 1) * 1000).toISOString(), type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } }),
        ].join('\n') + '\n',
      );
      return p;
    };
    const oldRollout = writeRollout(oldId, T + 1);
    const newRollout = writeRollout(newId, T + 10);

    // npm-wrapped codex: outer node wrapper has `codex resume <oldId>` in argv and holds NO rollout FD;
    // native child binary holds the live rollout FD.
    const fakes: FakeProc[] = [
      { pid: 100, ppid: 1, startSec: T - 10, command: '-zsh' },
      { pid: 200, ppid: 100, startSec: T, command: `node /opt/node/lib/node_modules/@openai/codex/bin/codex.js resume ${oldId}` },
      { pid: 201, ppid: 200, startSec: T, command: '/opt/node/lib/node_modules/@openai/codex/vendor/codex' },
    ];
    let childOpen: string[] = [oldRollout];
    let failOpenLookup = false;
    const d = new Discovery({
      claudeConfigDirs: [],
      codexHomes: [codexHome],
      ps: () => psText(fakes),
      home: base,
      cwdRoots: [base],
      herdr: 'off',
      now: () => (T + 60) * 1000,
      openFiles: (pid) => {
        if (failOpenLookup) throw new Error('lsof timed out');
        if (pid === 200) return { cwd: app, files: [] };
        if (pid === 201) return { cwd: app, files: childOpen };
        return undefined;
      },
    });

    // 1. Wrapper pid 200 binds oldId from child pid 201's open FD.
    const s1 = await d.scan();
    expect(s1).toHaveLength(1);
    expect(s1[0]!.pid).toBe(200);
    expect(s1[0]!.entry).toMatchObject({ bound: true, nativeId: oldId, kind: 'codex' });

    // 2. Transient openFiles failure keeps sticky binding rather than falsely dropping.
    failOpenLookup = true;
    const sTransient = await d.scan();
    expect(sTransient[0]!.entry).toMatchObject({ bound: true, nativeId: oldId });
    failOpenLookup = false;

    // 3. /clear -> child switches to newRollout: overrides stale `codex resume <oldId>` argv even with 2 rollouts in cwd!
    childOpen = [newRollout];
    const s2 = await d.scan();
    expect(s2[0]!.entry).toMatchObject({ bound: true, nativeId: newId });

    // 4. Child holds 0 open rollouts (e.g. /new before first message): drops binding, ignores stale argv, never guesses among directory files!
    childOpen = [];
    const s3 = await d.scan();
    expect(s3[0]!.entry.bound).toBe(false);
    expect(s3[0]!.entry.nativeId).toBeUndefined();
    expect(s3[0]!.entry.note).toContain('previous conversation ended or was cleared');

    // 5. Child holds >1 open rollouts: blocked (unbound), overrides stale `codex resume <oldId>` argv!
    childOpen = [oldRollout, newRollout];
    const s4 = await d.scan();
    expect(s4[0]!.entry.bound).toBe(false);
    expect(s4[0]!.entry.note).toContain('2 rollouts open at once');
  });

  it('Claude Code and agy: binds new id on switch, drops binding without guessing when registry or herdr session clears, and preserves sticky only when herdr transiently fails', async () => {
    const base = tmp();
    const c = claudeDir(base);
    const agyHome = join(base, 'agy-home');
    const app = join(base, 'app');
    mkdirSync(app, { recursive: true });
    const cc1 = '11111111-1111-4111-8111-111111111111';
    const cc2 = '11111111-1111-4111-8111-222222222222';
    const ag1 = '22222222-2222-4222-8222-111111111111';
    const ag2 = '22222222-2222-4222-8222-222222222222';

    c.registry(301, { sessionId: cc1, cwd: app, procStartSec: T });
    c.transcript(app, cc1, [{ type: 'user', message: { content: 'hi' }, uuid: 'u1' }]);
    c.transcript(app, cc2, [{ type: 'user', message: { content: 'hi 2' }, uuid: 'u2' }]);
    for (const id of [ag1, ag2]) {
      const logs = join(agyHome, 'brain', id, '.system_generated', 'logs');
      mkdirSync(logs, { recursive: true });
      writeFileSync(join(logs, 'transcript.jsonl'), JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' }) + '\n');
    }

    const fakes: FakeProc[] = [
      { pid: 10, ppid: 1, startSec: T - 100, command: 'herdr' },
      { pid: 20, ppid: 10, startSec: T - 90, command: '-zsh' },
      { pid: 301, ppid: 20, startSec: T, command: 'claude' },
      { pid: 302, ppid: 20, startSec: T + 1, command: 'agy' },
    ];
    let herdrAnswers = true;
    let agySession: string | undefined = ag1;
    let rev = 1;
    const herdrExec = async (_p: string, args: readonly string[]) => {
      if (!herdrAnswers) return undefined;
      if (args[0] === 'session' && args[1] === 'list') return JSON.stringify({ sessions: [{ name: 'default', default: true, running: true }] });
      if (args[0] === 'agent' && args[1] === 'list') {
        return JSON.stringify({
          result: {
            agents: [
              {
                pane_id: 'w1:p1',
                terminal_id: 'term_1',
                revision: rev,
                agent: 'agy',
                agent_status: 'idle',
                cwd: app,
                ...(agySession ? { agent_session: { agent: 'agy', kind: 'id', source: 'herdr:antigravity_cli', value: agySession } } : {}),
              },
            ],
          },
        });
      }
      if (args[0] === 'pane' && args[1] === 'process-info') return JSON.stringify({ result: { process_info: { shell_pid: 20 } } });
      return undefined;
    };

    const d = new Discovery({ claudeConfigDirs: [c.dir], agyHomes: [agyHome], ps: () => psText(fakes), home: base, cwdRoots: [base], herdrExec });

    // Initial scan: both bound.
    const r1 = new Map((await d.scan()).map((l) => [l.pid, l.entry]));
    expect(r1.get(301)).toMatchObject({ bound: true, nativeId: cc1 });
    expect(r1.get(302)).toMatchObject({ bound: true, nativeId: ag1 });

    // Transient herdr outage: agy keeps its binding and pane from herdr's last word, marked herdrStale (no new note: no change of the list).
    herdrAnswers = false;
    const rOutage = new Map((await d.scan()).map((l) => [l.pid, l.entry]));
    expect(rOutage.get(302)).toMatchObject({ bound: true, nativeId: ag1, herdrStale: true, where: { mux: 'herdr', pane: 'w1:p1' } });
    expect(rOutage.get(302)!.note).toBeUndefined();
    herdrAnswers = true;

    // Switch both to cc2 / ag2.
    c.registry(301, { sessionId: cc2, cwd: app, procStartSec: T });
    agySession = ag2;
    rev += 1;
    const r2 = new Map((await d.scan()).map((l) => [l.pid, l.entry]));
    expect(r2.get(301)).toMatchObject({ bound: true, nativeId: cc2 });
    expect(r2.get(302)).toMatchObject({ bound: true, nativeId: ag2 });

    // Confirmed clear/loss: Claude registry becomes stale, agy herdr clears agent_session -> both drop without guessing!
    c.registry(301, { sessionId: cc2, cwd: app, procStartSec: T - 500 });
    agySession = undefined;
    rev += 1;
    const r3 = new Map((await d.scan()).map((l) => [l.pid, l.entry]));
    expect(r3.get(301)).toMatchObject({ bound: false, note: expect.stringContaining('stale') });
    expect(r3.get(302)).toMatchObject({ bound: false, note: expect.stringContaining('did not report a session id') });
  });

  it('Codex FD precedence: stale herdrId loses to sole live open rollout FD and loses when openClosedAll is true; non-TTY codex child and empty openFiles trigger openClosedAll', async () => {
    const base = tmp();
    const codexHome = join(base, 'codex-home');
    const app = join(base, 'app');
    mkdirSync(app, { recursive: true });
    const dayDir = join(codexHome, 'sessions', '2026', '12', '08');
    mkdirSync(dayDir, { recursive: true });
    const oldId = '01000000-0000-7000-8000-000000000201';
    const newId = '01000000-0000-7000-8000-000000000202';
    const thirdId = '01000000-0000-7000-8000-000000000203';
    const writeRollout = (id: string, sec: number) => {
      const p = join(dayDir, `rollout-${id}.jsonl`);
      writeFileSync(
        p,
        [
          JSON.stringify({ timestamp: new Date(sec * 1000).toISOString(), type: 'session_meta', payload: { id, cwd: app, timestamp: new Date(sec * 1000).toISOString(), originator: 'codex_cli_rs' } }),
          JSON.stringify({ timestamp: new Date((sec + 1) * 1000).toISOString(), type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } }),
        ].join('\n') + '\n',
      );
      return p;
    };
    const oldRollout = writeRollout(oldId, T + 1);
    const newRollout = writeRollout(newId, T + 10);
    const thirdRollout = writeRollout(thirdId, T + 20);

    // Outer TTY wrapper -> non-TTY native codex child holding the rollout FD.
    const fakes: FakeProc[] = [
      { pid: 10, ppid: 1, startSec: T - 100, command: 'herdr' },
      { pid: 20, ppid: 10, startSec: T - 90, command: '-zsh' },
      { pid: 300, ppid: 20, startSec: T, command: 'node /opt/node/lib/node_modules/@openai/codex/bin/codex.js' },
      { pid: 301, ppid: 300, startSec: T, tty: null, command: '/opt/node/lib/node_modules/@openai/codex/vendor/codex' },
    ];
    let herdrSession = oldId;
    let rev = 1;
    let childFiles: string[] = [oldRollout];
    let childCwd: string | undefined = app;
    const herdrExec = async (_p: string, args: readonly string[]) => {
      if (args[0] === 'session' && args[1] === 'list') return JSON.stringify({ sessions: [{ name: 'default', default: true, running: true }] });
      if (args[0] === 'agent' && args[1] === 'list') {
        return JSON.stringify({
          result: {
            agents: [
              {
                pane_id: 'w1:p1',
                terminal_id: 'term_cx',
                revision: rev,
                agent: 'codex',
                agent_status: 'idle',
                cwd: app,
                agent_session: { agent: 'codex', kind: 'id', source: 'herdr:codex', value: herdrSession },
              },
            ],
          },
        });
      }
      if (args[0] === 'pane' && args[1] === 'process-info') return JSON.stringify({ result: { process_info: { shell_pid: 20 } } });
      return undefined;
    };

    const d = new Discovery({
      claudeConfigDirs: [],
      codexHomes: [codexHome],
      ps: () => psText(fakes),
      home: base,
      cwdRoots: [base],
      herdrExec,
      now: () => (T + 60) * 1000,
      openFiles: (pid) => {
        if (pid === 300) return { files: [] };
        if (pid === 301) return { ...(childCwd ? { cwd: childCwd } : {}), files: childFiles };
        return undefined;
      },
    });

    // 1. Bound to oldId via non-TTY child FD + herdrId.
    expect((await d.scan())[0]!.entry).toMatchObject({ bound: true, nativeId: oldId });

    // 2. Child opens newRollout while herdrId is still stale oldId -> sole open FD wins!
    childFiles = [newRollout];
    expect((await d.scan())[0]!.entry).toMatchObject({ bound: true, nativeId: newId });

    // 3. Multiple open FDs (>1): herdrId disambiguates ONLY if it matches one of the open FDs.
    childFiles = [newRollout, thirdRollout];
    herdrSession = thirdId;
    rev += 1;
    expect((await d.scan())[0]!.entry).toMatchObject({ bound: true, nativeId: thirdId });

    // Non-matching stale herdrId among >1 open FDs is blocked rather than binding stale id.
    herdrSession = oldId;
    rev += 1;
    const blockedScan = (await d.scan())[0]!;
    expect(blockedScan.entry.bound).toBe(false);
    expect(blockedScan.entry.note).toContain('2 rollouts open at once');

    // Re-bind to thirdId, then close all rollout FDs (openFiles returns { files: [] }, no cwd) while herdrId stays stale thirdId -> openClosedAll rejects stale herdrId!
    childFiles = [thirdRollout];
    herdrSession = thirdId;
    rev += 1;
    expect((await d.scan())[0]!.entry).toMatchObject({ bound: true, nativeId: thirdId });

    childFiles = [];
    childCwd = undefined;
    const closedAllScan = (await d.scan())[0]!;
    expect(closedAllScan.entry.bound).toBe(false);
    expect(closedAllScan.entry.nativeId).toBeUndefined();
    expect(closedAllScan.entry.note).toContain('previous conversation ended or was cleared');

    // A brand-new herdrId (different from prevBound) is accepted even when openClosedAll was true.
    herdrSession = newId;
    rev += 1;
    expect((await d.scan())[0]!.entry).toMatchObject({ bound: true, nativeId: newId });
  });

  it('validates Linux decimal procStart ticks via procStartMatches, falls back on non-Linux epoch strings, and populates pane.cwd for Claude herdrId', async () => {
    expect(procStartMatches('987654321', 501, T, () => '987654321')).toBe(true);
    expect(procStartMatches('987654321', 501, T, () => '111111')).toBe(false);
    expect(procStartMatches(String(T), 501, T, () => '12345')).toBe(true);
    expect(procStartMatches(String(T), 501, T, () => undefined)).toBe(true);
    expect(procStartMatches(String(T * 1000 + 400), 501, T, () => undefined)).toBe(true);
    expect(procStartMatches('12345', 501, T, () => undefined)).toBe(false);
    expect(readLinuxProcStartTicks(-1)).toBeUndefined();
    expect(ownersMatch(`pid:501:${T}`, `pid:501:${T + 1}`)).toBe(true);
    expect(ownersMatch(`pid:501:${T}`, `pid:501:${T + 2}`)).toBe(false);

    const base = tmp();
    const c = claudeDir(base);
    const app = join(base, 'work', 'proj');
    const outside = join(base, 'elsewhere');
    mkdirSync(app, { recursive: true });
    mkdirSync(outside, { recursive: true });
    const liveId = '5b1e0c2a-aaaa-4c2d-9e3f-0a1b2c3d4e5f';
    const staleId = '5b1e0c2a-bbbb-4c2d-9e3f-0a1b2c3d4e5f';
    const herdrOnlyId = '5b1e0c2a-cccc-4c2d-9e3f-0a1b2c3d4e5f';
    c.transcript(app, liveId, [{ type: 'user', message: { content: 'hi' } }]);
    c.transcript(app, staleId, [{ type: 'user', message: { content: 'stale' } }], { mtimeSec: T - 100 });
    c.transcript(app, herdrOnlyId, [{ type: 'user', message: { content: 'pane cwd' } }]);

    // Write Linux decimal clock-tick procStart strings in registry files.
    writeFileSync(
      join(c.dir, 'sessions', '601.json'),
      JSON.stringify({ pid: 601, sessionId: liveId, cwd: app, procStart: '44556677', kind: 'interactive', entrypoint: 'cli', status: 'idle' }),
    );
    writeFileSync(
      join(c.dir, 'sessions', '602.json'),
      JSON.stringify({ pid: 602, sessionId: staleId, cwd: app, procStart: '11223344', kind: 'interactive', entrypoint: 'cli', status: 'idle' }),
    );

    const fakes: FakeProc[] = [
      { pid: 10, ppid: 1, startSec: T - 100, command: 'herdr' },
      { pid: 20, ppid: 10, startSec: T - 90, command: '-zsh' },
      { pid: 601, ppid: 20, startSec: T, command: 'claude' },
      { pid: 602, ppid: 20, startSec: T + 1, command: 'claude' },
      { pid: 603, ppid: 20, startSec: T + 2, command: 'claude' },
    ];
    const herdrExec = async (_p: string, args: readonly string[]) => {
      if (args[0] === 'session' && args[1] === 'list') return JSON.stringify({ sessions: [{ name: 'default', default: true, running: true }] });
      if (args[0] === 'agent' && args[1] === 'list') {
        return JSON.stringify({
          result: {
            agents: [
              {
                pane_id: 'w1:p1',
                terminal_id: 'term_1',
                revision: 1,
                agent: 'claude',
                agent_status: 'idle',
                cwd: app,
                agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: herdrOnlyId },
              },
            ],
          },
        });
      }
      if (args[0] === 'pane' && args[1] === 'process-info') return JSON.stringify({ result: { process_info: { shell_pid: 20 } } });
      return undefined;
    };

    // Mock only pid 603 on the herdr pane via separate shell pid so herdr matching is unambiguous.
    const fakesWithPane: FakeProc[] = [
      ...fakes.slice(0, 4),
      { pid: 21, ppid: 10, startSec: T - 80, command: '-zsh' },
      { pid: 603, ppid: 21, startSec: T + 2, command: 'claude' },
    ];
    const herdrExec2 = async (_p: string, args: readonly string[]) => {
      if (args[0] === 'pane' && args[1] === 'process-info') {
        const paneIdx = args.indexOf('--pane');
        if (paneIdx >= 0 && args[paneIdx + 1] === 'w1:p1') return JSON.stringify({ result: { process_info: { shell_pid: 21 } } });
        return JSON.stringify({ result: { process_info: { shell_pid: 20 } } });
      }
      return herdrExec(_p, args);
    };

    const d = new Discovery({
      claudeConfigDirs: [c.dir],
      ps: () => psText(fakesWithPane),
      home: base,
      cwdRoots: [join(base, 'work')],
      herdrExec: herdrExec2,
      procStartTicks: (pid) => (pid === 601 ? '44556677' : pid === 602 ? '99887766' : undefined),
    });
    const list = await d.scan();
    const byPid = new Map(list.map((e) => [e.pid, e.entry]));
    expect(byPid.get(601)).toMatchObject({ bound: true, nativeId: liveId, cwd: '~/work/proj' });
    expect(byPid.get(602)).toMatchObject({ bound: false, note: expect.stringContaining('stale') });
    // pid 603 has no registry file and binds via herdrId: pane.cwd populates entry.cwd!
    expect(byPid.get(603)).toMatchObject({ bound: true, nativeId: herdrOnlyId, cwd: '~/work/proj' });
  });

  it('resolves subagent-reporting pane to existing non-subagent parent on cold start for agy/claude/codex, blocks grandchild chains and standalone --conversation=<subId>', async () => {
    const base = tmp();
    const proj = join(base, 'work', 'proj');
    mkdirSync(proj, { recursive: true });
    const agyHome = join(base, 'agy');
    const claude = claudeDir(base);
    const codexHome = join(base, 'codex');
    const codexDay = join(codexHome, 'sessions', '2026', '12', '08');
    mkdirSync(codexDay, { recursive: true });

    const agParent1 = '11111111-1111-4111-8111-111111111111';
    const agParent2 = '22222222-2222-4222-8222-222222222222';
    const agSub1 = '33333333-3333-4333-8333-333333333333';
    const agGrandchild = '44444444-4444-4444-8444-444444444444';

    const writeAgy = (id: string, lines: unknown[]) => {
      const logs = join(agyHome, 'brain', id, '.system_generated', 'logs');
      mkdirSync(logs, { recursive: true });
      const p = join(logs, 'transcript.jsonl');
      writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
      return p;
    };
    writeAgy(agParent1, [{ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'p1' }]);
    writeAgy(agParent2, [{ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'p2' }]);
    writeAgy(agSub1, [{ step_index: 0, source: 'SUBAGENT', type: 'SYSTEM_MESSAGE', isSubagent: true, parentConversationId: agParent1, content: 'sub' }]);
    writeAgy(agGrandchild, [{ step_index: 0, source: 'SUBAGENT', type: 'SYSTEM_MESSAGE', isSubagent: true, parentConversationId: agSub1, content: 'grandchild' }]);

    const ccParent = '5b1e0c2a-1111-4c2d-9e3f-0a1b2c3d4e5f';
    const ccSub = 'agent-sub-01';
    const ccParentPath = claude.transcript(proj, ccParent, [{ type: 'user', message: { content: 'cc parent' } }]);
    const ccSubDir = join(claude.dir, 'projects', ccParentPath.split('/').slice(-2, -1)[0]!, ccParent, 'subagents');
    mkdirSync(ccSubDir, { recursive: true });
    const ccSubPath = join(ccSubDir, `${ccSub}.jsonl`);
    writeFileSync(ccSubPath, JSON.stringify({ type: 'user', isSidechain: true, sessionId: ccParent, message: { content: 'sub' } }) + '\n');

    const cxParent = '01000000-0000-7000-8000-000000000901';
    const cxSub = '01000000-0000-7000-8000-000000000902';
    writeFileSync(
      join(codexDay, `rollout-2026-12-08T00-00-00-${cxParent}.jsonl`),
      JSON.stringify({ timestamp: '2026-12-08T00:00:00.000Z', type: 'session_meta', payload: { id: cxParent, cwd: proj, originator: 'codex_cli_rs' } }) + '\n',
    );
    writeFileSync(
      join(codexDay, `rollout-2026-12-08T00-00-05-${cxSub}.jsonl`),
      JSON.stringify({
        timestamp: '2026-12-08T00:00:05.000Z',
        type: 'session_meta',
        payload: { id: cxSub, cwd: proj, originator: 'codex_cli_rs', source: { subagent: { thread_spawn: { parent_thread_id: cxParent } } } },
      }) + '\n',
    );

    const fakes: FakeProc[] = [
      { pid: 10, ppid: 1, startSec: T - 100, command: 'herdr' },
      { pid: 21, ppid: 10, startSec: T - 90, command: '-zsh' },
      { pid: 22, ppid: 10, startSec: T - 90, command: '-zsh' },
      { pid: 23, ppid: 10, startSec: T - 90, command: '-zsh' },
      { pid: 24, ppid: 10, startSec: T - 90, command: '-zsh' },
      { pid: 25, ppid: 10, startSec: T - 90, command: '-zsh' },
      { pid: 26, ppid: 10, startSec: T - 90, command: '-zsh' },
      // Two agy parents in the same dir: pane 1 transiently reports subagent agSub1; pane 2 reports agParent2.
      { pid: 701, ppid: 21, startSec: T, command: 'agy' },
      { pid: 702, ppid: 22, startSec: T + 1, command: 'agy' },
      // Standalone subagent process with --conversation=<subId>: NEVER bound to agParent1!
      { pid: 703, ppid: 23, startSec: T + 2, command: `agy --conversation=${agSub1}` },
      // Grandchild chain whose parentId (agSub1) is itself a subagent: NEVER bound!
      { pid: 704, ppid: 24, startSec: T + 3, command: 'agy' },
      // Cold-start Claude parent whose pane reports subagent transcript + no registry file -> binds parent & gets pane.cwd.
      { pid: 705, ppid: 25, startSec: T + 4, command: 'claude' },
      // Cold-start Codex parent whose pane reports subagent rollout -> binds parent & gets pane.cwd.
      { pid: 706, ppid: 26, startSec: T + 5, command: 'codex' },
    ];
    const shellByPane: Record<string, number> = { 'w1:p1': 21, 'w1:p2': 22, 'w1:p3': 23, 'w1:p4': 24, 'w1:p5': 25, 'w1:p6': 26 };
    const herdrExec = async (_p: string, args: readonly string[]) => {
      if (args[0] === 'session' && args[1] === 'list') return JSON.stringify({ sessions: [{ name: 'default', default: true, running: true }] });
      if (args[0] === 'agent' && args[1] === 'list') {
        return JSON.stringify({
          result: {
            agents: [
              { pane_id: 'w1:p1', terminal_id: 't1', revision: 1, agent: 'agy', agent_status: 'working', cwd: proj, agent_session: { agent: 'agy', kind: 'id', value: agSub1 } },
              { pane_id: 'w1:p2', terminal_id: 't2', revision: 1, agent: 'agy', agent_status: 'idle', cwd: proj, agent_session: { agent: 'agy', kind: 'id', value: agParent2 } },
              { pane_id: 'w1:p3', terminal_id: 't3', revision: 1, agent: 'agy', agent_status: 'working', cwd: proj, agent_session: { agent: 'agy', kind: 'id', value: agSub1 } },
              { pane_id: 'w1:p4', terminal_id: 't4', revision: 1, agent: 'agy', agent_status: 'working', cwd: proj, agent_session: { agent: 'agy', kind: 'id', value: agGrandchild } },
              { pane_id: 'w1:p5', terminal_id: 't5', revision: 1, agent: 'claude', agent_status: 'working', cwd: proj, agent_session: { agent: 'claude', kind: 'path', value: ccSubPath } },
              { pane_id: 'w1:p6', terminal_id: 't6', revision: 1, agent: 'codex', agent_status: 'working', cwd: proj, agent_session: { agent: 'codex', kind: 'id', value: cxSub } },
            ],
          },
        });
      }
      if (args[0] === 'pane' && args[1] === 'process-info') {
        const idx = args.indexOf('--pane');
        const pid = idx >= 0 ? shellByPane[args[idx + 1]!] : undefined;
        return pid ? JSON.stringify({ result: { process_info: { shell_pid: pid } } }) : undefined;
      }
      return undefined;
    };

    const d = new Discovery({
      claudeConfigDirs: [claude.dir],
      codexHomes: [codexHome],
      agyHomes: [agyHome],
      ps: () => psText(fakes),
      openFiles: () => ({ files: [] }),
      home: base,
      cwdRoots: [join(base, 'work')],
      herdrExec,
      now: () => (T + 10) * 1000,
    });
    const list = await d.scan();
    const byPid = new Map(list.map((e) => [e.pid, e.entry]));
    expect(byPid.get(701)).toMatchObject({ bound: true, nativeId: agParent1, cwd: '~/work/proj' });
    expect(byPid.get(702)).toMatchObject({ bound: true, nativeId: agParent2, cwd: '~/work/proj' });
    expect(byPid.has(703)).toBe(false);
    expect(byPid.has(704)).toBe(false);
    expect(byPid.get(705)).toMatchObject({ bound: true, nativeId: ccParent, cwd: '~/work/proj' });
    expect(byPid.get(706)).toMatchObject({ bound: true, nativeId: cxParent, cwd: '~/work/proj' });
  });

  it('prevents order-dependent branch-(b) hijack against headless/later TTY parents, blocks ambiguous dual stray panes, and keeps FD-only Codex subagents hidden', async () => {
    const base = tmp();
    const proj = join(base, 'work', 'proj');
    mkdirSync(proj, { recursive: true });
    const agyHome = join(base, 'agy');
    const claude = claudeDir(base);
    const codexHome = join(base, 'codex');
    const codexDay = join(codexHome, 'sessions', '2026', '12', '08');
    mkdirSync(codexDay, { recursive: true });

    const writeAgy = (id: string, lines: unknown[]) => {
      const logs = join(agyHome, 'brain', id, '.system_generated', 'logs');
      mkdirSync(logs, { recursive: true });
      const p = join(logs, 'transcript.jsonl');
      writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
      return p;
    };

    const agHeadlessParent = '11111111-aaaa-4111-8111-111111111111';
    const agSubOfHeadless = '22222222-aaaa-4222-8222-222222222222';
    const agExitedParent = '33333333-aaaa-4333-8333-333333333333';
    const agStrayA = '44444444-aaaa-4444-8444-444444444444';
    const agStrayB = '55555555-aaaa-4555-8555-555555555555';
    const ccLaterParent = '5b1e0c2a-aaaa-4c2d-9e3f-0a1b2c3d4e5f';
    const ccStraySub = 'agent-stray-01';
    const cxParent = '01000000-0000-7000-8000-000000000911';
    const cxSub = '01000000-0000-7000-8000-000000000912';

    writeAgy(agHeadlessParent, [{ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'headless parent' }]);
    writeAgy(agSubOfHeadless, [{ step_index: 0, source: 'SUBAGENT', type: 'SYSTEM_MESSAGE', isSubagent: true, parentConversationId: agHeadlessParent, content: 'sub' }]);
    writeAgy(agExitedParent, [{ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'exited parent' }]);
    writeAgy(agStrayA, [{ step_index: 0, source: 'SUBAGENT', type: 'SYSTEM_MESSAGE', isSubagent: true, parentConversationId: agExitedParent, content: 'stray a' }]);
    writeAgy(agStrayB, [{ step_index: 0, source: 'SUBAGENT', type: 'SYSTEM_MESSAGE', isSubagent: true, parentConversationId: agExitedParent, content: 'stray b' }]);

    const ccParentPath = claude.transcript(proj, ccLaterParent, [{ type: 'user', message: { content: 'cc parent' } }]);
    const ccSubDir = join(claude.dir, 'projects', ccParentPath.split('/').slice(-2, -1)[0]!, ccLaterParent, 'subagents');
    mkdirSync(ccSubDir, { recursive: true });
    const ccSubPath = join(ccSubDir, `${ccStraySub}.jsonl`);
    writeFileSync(ccSubPath, JSON.stringify({ type: 'user', isSidechain: true, sessionId: ccLaterParent, message: { content: 'sub' } }) + '\n');
    // Real TTY parent appears AFTER the stray pane in `ps` order.
    claude.registry(806, { sessionId: ccLaterParent, cwd: proj, procStartSec: T + 6, status: 'idle' });

    writeFileSync(
      join(codexDay, `rollout-2026-12-08T00-00-00-${cxParent}.jsonl`),
      JSON.stringify({ timestamp: '2026-12-08T00:00:00.000Z', type: 'session_meta', payload: { id: cxParent, cwd: proj, originator: 'codex_cli_rs' } }) + '\n',
    );
    const cxSubRollout = join(codexDay, `rollout-2026-12-08T00-00-05-${cxSub}.jsonl`);
    writeFileSync(
      cxSubRollout,
      JSON.stringify({
        timestamp: '2026-12-08T00:00:05.000Z',
        type: 'session_meta',
        payload: { id: cxSub, cwd: proj, originator: 'codex_cli_rs', source: { subagent: { thread_spawn: { parent_thread_id: cxParent } } } },
      }) + '\n',
    );

    const fakes: FakeProc[] = [
      { pid: 10, ppid: 1, startSec: T - 100, command: 'herdr' },
      { pid: 31, ppid: 10, startSec: T - 90, command: '-zsh' },
      { pid: 32, ppid: 10, startSec: T - 90, command: '-zsh' },
      { pid: 33, ppid: 10, startSec: T - 90, command: '-zsh' },
      { pid: 34, ppid: 10, startSec: T - 90, command: '-zsh' },
      { pid: 35, ppid: 10, startSec: T - 90, command: '-zsh' },
      { pid: 36, ppid: 10, startSec: T - 90, command: '-zsh' },
      // Stray TTY pane pointing at agSubOfHeadless while real parent is headless (tty: null).
      { pid: 801, ppid: 31, startSec: T, command: 'agy' },
      { pid: 802, ppid: 1, tty: null, startSec: T - 10, command: `agy --conversation=${agHeadlessParent}` },
      // Two stray panes both claiming exited parent agExitedParent -> BOTH must be treated as subagent!
      { pid: 803, ppid: 32, startSec: T + 1, command: 'agy' },
      { pid: 804, ppid: 33, startSec: T + 2, command: 'agy' },
      // Stray Claude pane BEFORE real TTY parent in ps order -> stray is hidden, pid 806 keeps ccLaterParent!
      { pid: 805, ppid: 34, startSec: T + 3, command: 'claude' },
      { pid: 806, ppid: 35, startSec: T + 4, command: 'claude' },
      // Codex process holding ONLY subagent rollout FD (openSubagents.length > 0, held.size === 0) -> hidden as subagent!
      { pid: 807, ppid: 36, startSec: T + 5, command: 'codex' },
    ];
    const shellByPane: Record<string, number> = { 'w1:p1': 31, 'w1:p2': 32, 'w1:p3': 33, 'w1:p4': 34, 'w1:p5': 35, 'w1:p6': 36 };
    const herdrExec = async (_p: string, args: readonly string[]) => {
      if (args[0] === 'session' && args[1] === 'list') return JSON.stringify({ sessions: [{ name: 'default', default: true, running: true }] });
      if (args[0] === 'agent' && args[1] === 'list') {
        return JSON.stringify({
          result: {
            agents: [
              { pane_id: 'w1:p1', terminal_id: 't1', revision: 1, agent: 'agy', agent_status: 'working', cwd: proj, agent_session: { agent: 'agy', kind: 'id', value: agSubOfHeadless } },
              { pane_id: 'w1:p2', terminal_id: 't2', revision: 1, agent: 'agy', agent_status: 'working', cwd: proj, agent_session: { agent: 'agy', kind: 'id', value: agStrayA } },
              { pane_id: 'w1:p3', terminal_id: 't3', revision: 1, agent: 'agy', agent_status: 'working', cwd: proj, agent_session: { agent: 'agy', kind: 'id', value: agStrayB } },
              { pane_id: 'w1:p4', terminal_id: 't4', revision: 1, agent: 'claude', agent_status: 'working', cwd: proj, agent_session: { agent: 'claude', kind: 'path', value: ccSubPath } },
              { pane_id: 'w1:p5', terminal_id: 't5', revision: 1, agent: 'claude', agent_status: 'idle', cwd: proj, agent_session: { agent: 'claude', kind: 'id', value: ccLaterParent } },
              { pane_id: 'w1:p6', terminal_id: 't6', revision: 1, agent: 'codex', agent_status: 'working', cwd: proj, agent_session: { agent: 'codex', kind: 'id', value: cxSub } },
            ],
          },
        });
      }
      if (args[0] === 'pane' && args[1] === 'process-info') {
        const idx = args.indexOf('--pane');
        const pid = idx >= 0 ? shellByPane[args[idx + 1]!] : undefined;
        return pid ? JSON.stringify({ result: { process_info: { shell_pid: pid } } }) : undefined;
      }
      return undefined;
    };

    const d = new Discovery({
      claudeConfigDirs: [claude.dir],
      codexHomes: [codexHome],
      agyHomes: [agyHome],
      ps: () => psText(fakes),
      openFiles: (pid) => (pid === 807 ? { cwd: proj, files: [cxSubRollout] } : { files: [] }),
      home: base,
      cwdRoots: [join(base, 'work')],
      herdrExec,
      now: () => (T + 10) * 1000,
    });
    const list = await d.scan();
    const byPid = new Map(list.map((e) => [e.pid, e.entry]));
    expect(byPid.has(801)).toBe(false);
    expect(byPid.has(803)).toBe(false);
    expect(byPid.has(804)).toBe(false);
    expect(byPid.has(805)).toBe(false);
    expect(byPid.get(806)).toMatchObject({ bound: true, nativeId: ccLaterParent, cwd: '~/work/proj' });
    expect(byPid.has(807)).toBe(false);
  });

  it('agy: explicit --conversation=<id> pins each pane to its own conversation even when herdr reports a colliding sibling id, while true duplicate panes bind earlier and mark second duplicate', async () => {
    const base = tmp();
    const agyHome = join(base, 'agy');
    const proj = join(base, 'work', 'proj');
    mkdirSync(proj, { recursive: true });
    const idA = '11111111-1111-4111-8111-111111111111';
    const idB = '22222222-2222-4222-8222-222222222222';
    const idSub = '33333333-3333-4333-8333-333333333333';
    for (const id of [idA, idB]) {
      const logDir = join(agyHome, 'brain', id, '.system_generated', 'logs');
      mkdirSync(logDir, { recursive: true });
      writeFileSync(join(logDir, 'transcript.jsonl'), '{"step_index":0,"source":"USER","type":"USER_INPUT","content":"hi"}\n');
    }
    const subDir = join(agyHome, 'brain', idSub, '.system_generated', 'logs');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, 'transcript.jsonl'), JSON.stringify({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `[Message] sender=${idA} role=Reviewer` }) + '\n');

    const T = Math.floor(Date.now() / 1000) - 600;
    const fakes = [
      { pid: 100, ppid: 1, startSec: T - 100, tty: null, command: 'herdr server' },
      { pid: 201, ppid: 100, startSec: T - 50, tty: 'pts/1', command: '-zsh' },
      { pid: 202, ppid: 100, startSec: T - 40, tty: 'pts/2', command: '-zsh' },
      { pid: 203, ppid: 100, startSec: T - 30, tty: 'pts/3', command: '-zsh' },
      { pid: 204, ppid: 100, startSec: T - 20, tty: 'pts/4', command: '-zsh' },
      // Two distinct explicit-conversation panes in the same cwd where herdr mistakenly reports idB on BOTH:
      { pid: 301, ppid: 201, startSec: T, tty: 'pts/1', command: `agy --conversation=${idA}` },
      { pid: 302, ppid: 202, startSec: T + 10, tty: 'pts/2', command: `agy --conversation=${idB}` },
      // A third pane genuinely holding the SAME conversation idB:
      { pid: 303, ppid: 203, startSec: T + 20, tty: 'pts/3', command: `agy --conversation=${idB}` },
      // A subagent launched explicitly via argv must still be excluded:
      { pid: 304, ppid: 204, startSec: T + 30, tty: 'pts/4', command: `agy --conversation=${idSub}` },
    ];
    const shellByPane: Record<string, number> = { 'w1:p1': 201, 'w1:p2': 202, 'w1:p3': 203, 'w1:p4': 204 };
    const herdrExec: HerdrExec = async (_bin, args) => {
      if (args[0] === 'session' && args[1] === 'list') return JSON.stringify({ sessions: [{ name: 'default', default: true, running: true }] });
      if (args[0] === 'pane' && args[1] === 'list') {
        return JSON.stringify({
          panes: Object.keys(shellByPane).map((pane_id) => ({ pane_id, terminal_id: `t_${pane_id}` })),
        });
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        return JSON.stringify({
          result: {
            agents: [
              // Both p1 and p2 get colliding idB from herdr's workspace heuristic!
              { pane_id: 'w1:p1', terminal_id: 't_w1:p1', revision: 1, agent: 'agy', agent_status: 'idle', cwd: proj, agent_session: { kind: 'id', value: idB, agent: 'agy' } },
              { pane_id: 'w1:p2', terminal_id: 't_w1:p2', revision: 1, agent: 'agy', agent_status: 'idle', cwd: proj, agent_session: { kind: 'id', value: idB, agent: 'agy' } },
              { pane_id: 'w1:p3', terminal_id: 't_w1:p3', revision: 1, agent: 'agy', agent_status: 'idle', cwd: proj, agent_session: { kind: 'id', value: idB, agent: 'agy' } },
              { pane_id: 'w1:p4', terminal_id: 't_w1:p4', revision: 1, agent: 'agy', agent_status: 'idle', cwd: proj, agent_session: { kind: 'id', value: idSub, agent: 'agy' } },
            ],
          },
        });
      }
      if (args[0] === 'pane' && args[1] === 'process-info') {
        const idx = args.indexOf('--pane');
        const pid = idx >= 0 ? shellByPane[args[idx + 1]!] : undefined;
        return pid ? JSON.stringify({ result: { process_info: { shell_pid: pid } } }) : undefined;
      }
      return undefined;
    };

    const d = new Discovery({
      claudeConfigDirs: [],
      codexHomes: [],
      agyHomes: [agyHome],
      ps: () => psText(fakes),
      home: base,
      cwdRoots: [join(base, 'work')],
      herdrExec,
      now: () => (T + 60) * 1000,
    });
    const list = await d.scan();
    const byPid = new Map(list.map((e) => [e.pid, e.entry]));
    expect(byPid.get(301)).toMatchObject({ bound: true, nativeId: idA, cwd: '~/work/proj' });
    expect(byPid.get(302)).toMatchObject({ bound: true, nativeId: idB, cwd: '~/work/proj' });
    expect(byPid.get(303)).toMatchObject({
      bound: false,
      nativeId: idB,
      note: 'the same conversation is open in another terminal',
    });
    expect(byPid.has(304)).toBe(false);

    // /clear or /new inside pane 301: herdr switches to a brand-new non-colliding conversation idC
    // born after process start -> Discovery follows idC instead of staying frozen on argv idA.
    const idC = '55555555-5555-4555-8555-555555555555';
    const cDir = join(agyHome, 'brain', idC, '.system_generated', 'logs');
    mkdirSync(cDir, { recursive: true });
    writeFileSync(join(cDir, 'transcript.jsonl'), '{"step_index":0,"source":"USER","type":"USER_INPUT","content":"new"}\n');
    const switchedHerdrExec: HerdrExec = async (bin, args) => {
      if (args[0] === 'agent' && args[1] === 'list') {
        return JSON.stringify({
          result: {
            agents: [
              { pane_id: 'w1:p1', terminal_id: 't_w1:p1', revision: 2, agent: 'agy', agent_status: 'idle', cwd: proj, agent_session: { kind: 'id', value: idC, agent: 'agy' } },
              { pane_id: 'w1:p2', terminal_id: 't_w1:p2', revision: 2, agent: 'agy', agent_status: 'idle', cwd: proj, agent_session: { kind: 'id', value: idB, agent: 'agy' } },
              { pane_id: 'w1:p3', terminal_id: 't_w1:p3', revision: 2, agent: 'agy', agent_status: 'idle', cwd: proj, agent_session: { kind: 'id', value: idB, agent: 'agy' } },
            ],
          },
        });
      }
      return herdrExec(bin, args, 1000);
    };
    const fakesWithOutside = [
      ...fakes,
      // agy --conversation outside herdr must remain unbound and never bypass cwdRoots.
      { pid: 305, ppid: 1, startSec: T + 40, tty: 'pts/5', command: `agy --conversation=${idA}` },
    ];
    const d2 = new Discovery({
      claudeConfigDirs: [],
      codexHomes: [],
      agyHomes: [agyHome],
      ps: () => psText(fakesWithOutside),
      home: base,
      cwdRoots: [join(base, 'work')],
      herdrExec: switchedHerdrExec,
      now: () => (T + 120) * 1000,
    });
    const list2 = await d2.scan();
    const byPid2 = new Map(list2.map((e) => [e.pid, e.entry]));
    expect(byPid2.get(301)).toMatchObject({ bound: true, harnessKind: 'agy', nativeId: idC, conversationId: idC });
    expect(byPid2.get(305)).toMatchObject({ bound: false, harnessKind: 'agy', note: expect.stringContaining('agy outside herdr') });
    expect(byPid2.get(305)!.conversationId).toBeUndefined();
  });

  it('a Codex pane herdr reports no session id for says which Codex home lacks herdr\'s hook and how to install it; the binder\'s table is kept in its file across a restart', async () => {
    const base = tmp();
    const hooked = join(base, '.codex');
    const bare = join(base, '.config', 'codex');
    mkdirSync(hooked, { recursive: true });
    mkdirSync(bare, { recursive: true });
    writeFileSync(join(hooked, 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `bash '${hooked}/herdr-agent-state.sh' session` }] }] } }));
    const proj = join(base, 'work', 'proj');
    mkdirSync(proj, { recursive: true });
    const T = Math.floor(Date.now() / 1000) - 600;
    const fakes = [
      { pid: 100, ppid: 1, startSec: T - 100, tty: null, command: 'herdr server' },
      { pid: 201, ppid: 100, startSec: T - 50, tty: 'pts/1', command: '-zsh' },
      { pid: 301, ppid: 201, startSec: T, tty: 'pts/1', command: 'codex --yolo' },
    ];
    const herdrExec: HerdrExec = async (_bin, args) => {
      if (args[0] === 'session' && args[1] === 'list') return JSON.stringify({ sessions: [{ name: 'default', default: true, running: true }] });
      if (args[0] === 'pane' && args[1] === 'list') return JSON.stringify({ panes: [{ pane_id: 'w1:p1', terminal_id: 't_w1:p1' }] });
      if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ result: { agents: [{ pane_id: 'w1:p1', terminal_id: 't_w1:p1', revision: 1, agent: 'codex', agent_status: 'idle', cwd: proj }] } });
      if (args[0] === 'pane' && args[1] === 'process-info') return JSON.stringify({ result: { process_info: { shell_pid: 201 } } });
      return undefined;
    };
    const binderFile = join(base, 'observe-binder.json');
    const opts = { claudeConfigDirs: [], codexHomes: [hooked, bare], agyHomes: [], ps: () => psText(fakes), openFiles: () => ({ cwd: proj, files: [] }), home: base, cwdRoots: [join(base, 'work')], herdrExec, binderFile };
    const [cx] = await new Discovery(opts).scan();
    expect(cx!.entry).toMatchObject({ bound: false, harnessKind: 'codex', where: { mux: 'herdr', pane: 'w1:p1' } });
    expect(cx!.entry.note).toContain("herdr's codex hook is not installed in ~/.config/codex, so herdr cannot report the session id of a codex started with it: `CODEX_HOME=~/.config/codex herdr integration install codex`");
    expect(cx!.entry.note).not.toContain('~/.codex,');

    // Installed there too: nothing to say.
    writeFileSync(join(bare, 'hooks.json'), readFileSync(join(hooked, 'hooks.json')));
    const [again] = await new Discovery(opts).scan();
    expect(again!.entry.note ?? '').not.toContain('hook');

    // The binder's table: written (0600) after a scan that changed it, read back before the first scan of the next executor.
    const d = new Discovery(opts);
    d.binder.claims.set('/t/K.jsonl', 'pid:301:' + T);
    d.binder.bound.set('pid:301:' + T, { kind: 'codex', nativeId: 'K', path: '/t/K.jsonl', explicit: false });
    d.binder.claims.set('/t/gone.jsonl', 'pid:999:1');
    await d.scan();
    expect(statSync(binderFile).mode & 0o777).toBe(0o600);
    const next = new Discovery(opts);
    expect(next.binder.claims.get('/t/gone.jsonl')).toBe('');
    expect(next.binder.claims.has('/t/K.jsonl')).toBe(true);
  });

  it('Codex TUI as a client of a shared `codex app-server --managed-daemon`: the rollout the server it talks to holds in its cwd is its own; a server shared in one cwd falls back to the guess, which says the choices', async () => {
    const base = tmp();
    const codexHome = join(base, 'codex-home');
    const app = join(base, 'app');
    const app2 = join(base, 'app2');
    const app3 = join(base, 'app3');
    for (const d of [app, app2, app3]) mkdirSync(d, { recursive: true });
    const dayDir = join(codexHome, 'sessions', '2026', '12', '09');
    mkdirSync(dayDir, { recursive: true });
    const nowSec = Math.floor(Date.now() / 1000);
    const start = nowSec - 5 * 86400;
    const writeRollout = (id: string, cwd: string, metaSec: number, mtimeSec: number, extra: Record<string, unknown> = {}) => {
      const p = join(dayDir, `rollout-${id}.jsonl`);
      const lines = [
        { timestamp: new Date(metaSec * 1000).toISOString(), type: 'session_meta', payload: { id, cwd, timestamp: new Date(metaSec * 1000).toISOString(), originator: 'codex-tui', ...extra } },
        { timestamp: new Date((metaSec + 1) * 1000).toISOString(), type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
      ];
      writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
      utimesSync(p, new Date(mtimeSec * 1000), new Date(mtimeSec * 1000));
      return p;
    };
    const id = (n: number) => `01a20000-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`;
    // In `app`: the TUI's first conversation (born with it), two it started later, and one another (exited) process
    // wrote last; the server holds the live one.
    writeRollout(id(1), app, start + 1, nowSec - 4000);
    writeRollout(id(2), app, start + 3600, nowSec - 3000);
    const live = writeRollout(id(3), app, start + 7200, nowSec - 600);
    writeRollout(id(4), app, start + 8000, nowSec - 30);
    // The server also holds a sub-agent of it, and a conversation in another cwd for another TUI.
    const sub = writeRollout(id(5), app, start + 7300, nowSec - 20, { source: { subagent: { thread_spawn: { parent_thread_id: id(3) } } } });
    const other = writeRollout(id(6), app2, start + 100, nowSec - 50);
    // In `app3`: two TUIs on the same server, which holds one conversation there.
    const shared = writeRollout(id(7), app3, start + 200, nowSec - 40);
    const fakes: FakeProc[] = [
      { pid: 20, ppid: 1, startSec: start - 90, command: '-zsh' },
      { pid: 21, ppid: 1, startSec: start - 90, command: '-zsh' },
      { pid: 22, ppid: 1, startSec: start - 90, command: '-zsh' },
      { pid: 23, ppid: 1, startSec: start - 90, command: '-zsh' },
      { pid: 401, ppid: 20, startSec: start, command: 'codex --yolo' },
      { pid: 402, ppid: 21, startSec: start + 50, command: 'codex' },
      { pid: 404, ppid: 22, startSec: start + 150, command: 'codex' },
      { pid: 405, ppid: 23, startSec: start + 160, command: 'codex' },
      { pid: 499, ppid: 1, tty: null, startSec: start - 200, command: 'codex app-server --listen unix:// --managed-daemon' },
      { pid: 500, ppid: 499, tty: null, startSec: start - 200, command: '/home/u/.codex/packages/app-server-daemon/releases/0.175.0/bin/codex app-server --listen unix:// --analytics-default-enabled --managed-daemon' },
    ];
    const asked: Array<[number[], number[]]> = [];
    const d = new Discovery({
      claudeConfigDirs: [],
      codexHomes: [codexHome],
      agyHomes: [],
      herdr: 'off',
      ps: () => psText(fakes),
      home: base,
      cwdRoots: [base],
      now: () => nowSec * 1000,
      openFiles: (pid) =>
        pid === 500
          ? { files: [live, sub, other, shared] }
          : { cwd: pid === 401 ? app : pid === 402 ? app2 : app3, files: [] },
      codexServerLinks: (clients, servers) => {
        asked.push([[...clients], [...servers]]);
        return new Map([401, 402, 404, 405].map((c) => [c, [500]]));
      },
    });
    const list = await d.scan();
    const byPid = new Map(list.map((l) => [l.pid, l.entry]));
    expect(asked[0]![1]).toEqual([499, 500]);
    expect(byPid.get(401)).toMatchObject({ bound: true, nativeId: id(3) });
    expect(byPid.get(402)).toMatchObject({ bound: true, nativeId: id(6) });
    // Neither of the two in `app3` can claim what the server holds there; each guesses with the other as a rival.
    const lastAt = Math.floor((nowSec - 40) / 60) * 60_000;
    expect(byPid.get(404)).toMatchObject({ bound: false, candidates: [{ nativeId: id(7), lastAt }] });
    expect(byPid.get(405)).toMatchObject({ bound: false, candidates: [{ nativeId: id(7), lastAt }] });
    // A person chooses it for 404: bound there (and kept), offered no more to 405, refused for it.
    const ref404 = byPid.get(404)!.ref;
    const ref405 = byPid.get(405)!.ref;
    expect(d.choose(ref404, id(1))).toMatchObject({ ok: false, code: 'not_a_choice' });
    expect(d.choose(ref404, id(7))).toEqual({ ok: true });
    for (let i = 0; i < 2; i++) {
      const again = new Map((await d.scan()).map((l) => [l.pid, l.entry]));
      expect(again.get(404)).toMatchObject({ bound: true, nativeId: id(7) });
      expect(again.get(405)).toMatchObject({ bound: false });
      expect(again.get(405)!.candidates).toBeUndefined();
      expect(again.get(401)).toMatchObject({ bound: true, nativeId: id(3) });
    }
    expect(d.choose(ref404, id(7))).toEqual({ ok: true, already: true });
    expect(d.choose(ref405, id(7))).toMatchObject({ ok: false, code: 'not_a_choice' });
    expect(d.choose('d_nobody', id(7))).toMatchObject({ ok: false, code: 'not_found' });
    // The app-server itself is never listed.
    expect(byPid.has(500)).toBe(false);
    expect(byPid.has(499)).toBe(false);
  });

  it('Codex TUI on a managed app-server that still holds an exited TUI\'s conversation in the same cwd: never that one, its own once it is written, and two TUIs on one server each keep the one born with it', async () => {
    const base = tmp();
    const codexHome = join(base, 'codex-home');
    const app = join(base, 'app');
    const app2 = join(base, 'app2');
    for (const d of [app, app2]) mkdirSync(d, { recursive: true });
    const dayDir = join(codexHome, 'sessions', '2026', '12', '11');
    mkdirSync(dayDir, { recursive: true });
    const nowSec = Math.floor(Date.now() / 1000);
    const start = nowSec - 1000;
    const writeRollout = (id: string, cwd: string, metaSec: number, mtimeSec: number) => {
      const p = join(dayDir, `rollout-${id}.jsonl`);
      const lines = [
        { timestamp: new Date(metaSec * 1000).toISOString(), type: 'session_meta', payload: { id, cwd, timestamp: new Date(metaSec * 1000).toISOString(), originator: 'codex-tui' } },
        { timestamp: new Date((metaSec + 1) * 1000).toISOString(), type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
      ];
      writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
      utimesSync(p, new Date(mtimeSec * 1000), new Date(mtimeSec * 1000));
      return p;
    };
    const id = (n: number) => `01a26000-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`;
    // The server loaded this one two days ago for a TUI that has exited, and keeps it.
    const stale = writeRollout(id(1), app, start - 2 * 86400, start - 36000);
    const fakes: FakeProc[] = [
      { pid: 20, ppid: 1, startSec: start - 90, command: '-zsh' },
      { pid: 21, ppid: 1, startSec: start - 90, command: '-zsh' },
      { pid: 22, ppid: 1, startSec: start - 90, command: '-zsh' },
      { pid: 401, ppid: 20, startSec: start, command: 'codex --yolo' },
      { pid: 500, ppid: 1, tty: null, startSec: start - 3 * 86400, command: '/home/u/.codex/packages/app-server-daemon/releases/0.175.0/bin/codex app-server --listen unix:// --managed-daemon' },
    ];
    let held = [stale];
    const opts: ConstructorParameters<typeof Discovery>[0] = {
      claudeConfigDirs: [],
      codexHomes: [codexHome],
      agyHomes: [],
      herdr: 'off',
      ps: () => psText(fakes),
      home: base,
      cwdRoots: [base],
      now: () => nowSec * 1000,
      openFiles: (pid) => (pid === 500 ? { files: held } : { cwd: pid === 403 ? app2 : app, files: [] }),
      codexServerLinks: (clients) => new Map(clients.map((c) => [c, [500]])),
    };
    const d = new Discovery(opts);
    const byPid = async () => new Map((await d.scan()).map((l) => [l.pid, l.entry]));
    // Started, nothing sent yet: the server holds only the old conversation, which is not its.
    expect((await byPid()).get(401)).toMatchObject({ bound: false });
    // Its first message: its rollout, born with it, is held too; it is its own, and stays.
    const live = writeRollout(id(2), app, start + 1, nowSec - 5);
    held = [stale, live];
    for (let i = 0; i < 2; i++) expect((await byPid()).get(401)).toMatchObject({ bound: true, nativeId: id(2) });

    // A second TUI on the same server in the same cwd, and one in another cwd: each keeps the one born with it,
    // whichever was written last.
    fakes.push({ pid: 402, ppid: 21, startSec: start + 600, command: 'codex' }, { pid: 403, ppid: 22, startSec: start + 700, command: 'codex' });
    const second = writeRollout(id(3), app, start + 601, nowSec - 2);
    const third = writeRollout(id(4), app2, start + 702, nowSec - 1);
    held = [stale, live, second, third];
    for (let i = 0; i < 2; i++) {
      const m = await byPid();
      expect(m.get(401)).toMatchObject({ bound: true, nativeId: id(2) });
      expect(m.get(402)).toMatchObject({ bound: true, nativeId: id(3) });
      expect(m.get(403)).toMatchObject({ bound: true, nativeId: id(4) });
    }
    // A fresh executor (no table) tells the same from the same processes.
    const fresh = new Discovery(opts);
    const m = new Map((await fresh.scan()).map((l) => [l.pid, l.entry]));
    expect(m.get(401)).toMatchObject({ bound: true, nativeId: id(2) });
    expect(m.get(402)).toMatchObject({ bound: true, nativeId: id(3) });
  });

  it('a refusal among several conversations names them, the last written first, on the binding', () => {
    const b = new Binder();
    const p1 = proc(1, { kind: 'codex' });
    const p2 = proc(3, { kind: 'codex' });
    const r = b.round([p1, p2], files({}, [cand('K', T + 2, { mtimeSec: T + 100 }), cand('L', T + 60, { mtimeSec: T + 200 })]));
    const one = r.get(p1.owner);
    expect(one).toMatchObject({ bound: false, candidates: [{ nativeId: 'L', lastAt: Math.floor((T + 200) / 60) * 60_000 }, { nativeId: 'K', lastAt: Math.floor((T + 100) / 60) * 60_000 }] });
  });

  it('tmux: binds Codex holding an open rollout FD in archived_sessions/, while leaving Codex without rollout and Claude without transcript cleanly unbound', async () => {
    const base = tmp();
    const codexHome = join(base, '.codex');
    const c = claudeDir(base);
    const archivedDir = join(codexHome, 'archived_sessions');
    const projA = join(base, 'work', 'repo-a');
    const projB = join(base, 'work', 'repo-b');
    mkdirSync(archivedDir, { recursive: true });
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });

    const cxArchId = '01900000-0000-7000-8000-000000000001';
    const cxArchPath = join(archivedDir, `rollout-2026-07-22T21-30-29-${cxArchId}.jsonl`);
    writeFileSync(
      cxArchPath,
      JSON.stringify({ timestamp: '2026-07-22T21:30:29.000Z', type: 'session_meta', payload: { id: cxArchId, cwd: projA, originator: 'codex_cli_rs', source: 'cli' } }) + '\n',
    );
    const ccUnwrittenId = '44444444-4444-4444-8444-444444444444';

    const T = Math.floor(Date.now() / 1000) - 3600;
    c.registry(903, { sessionId: ccUnwrittenId, cwd: projB, procStartSec: T + 20 });
    const fakes = [
      { pid: 100, ppid: 1, startSec: T - 100, tty: null, command: 'tmux: server' },
      { pid: 201, ppid: 100, startSec: T - 50, tty: 'pts/1', command: '-bash' },
      { pid: 202, ppid: 100, startSec: T - 50, tty: 'pts/2', command: '-bash' },
      { pid: 203, ppid: 100, startSec: T - 50, tty: 'pts/3', command: '-bash' },
      // Codex holding an open FD in archived_sessions/
      { pid: 901, ppid: 201, startSec: T, tty: 'pts/1', command: 'codex' },
      // Codex with no open rollout FD and no matching rollout
      { pid: 902, ppid: 202, startSec: T + 10, tty: 'pts/2', command: 'codex' },
      // Claude with registry file but no transcript file written yet
      { pid: 903, ppid: 203, startSec: T + 20, tty: 'pts/3', command: 'claude' },
    ];

    const d = new Discovery({
      claudeConfigDirs: [c.dir],
      codexHomes: [codexHome],
      agyHomes: [],
      herdr: 'off',
      ps: () => psText(fakes),
      openFiles: (pid) => {
        if (pid === 901) return { cwd: projA, files: [cxArchPath] };
        if (pid === 902) return { cwd: projA, files: [] };
        return { files: [] };
      },
      home: base,
      cwdRoots: [join(base, 'work')],
      now: () => (T + 3600) * 1000,
    });
    const list = await d.scan();
    const byPid = new Map(list.map((e) => [e.pid, e.entry]));
    expect(byPid.get(901)).toMatchObject({ bound: true, harnessKind: 'codex', nativeId: cxArchId, conversationId: cxArchId, where: { mux: 'tmux' }, cwd: '~/work/repo-a' });
    expect(byPid.get(902)).toMatchObject({
      bound: false,
      harnessKind: 'codex',
      where: { mux: 'tmux' },
      note: 'no conversation of its own yet (Codex writes its rollout after the first message)',
    });
    expect(byPid.get(902)!.conversationId).toBeUndefined();
    expect(byPid.get(903)).toMatchObject({
      bound: false,
      harnessKind: 'claude-code',
      nativeId: ccUnwrittenId,
      where: { mux: 'tmux' },
      note: 'starting: no transcript yet',
    });
    expect(byPid.get(903)!.conversationId).toBeUndefined();
  });
});

describe("session hooks: the harness's own word on which session its process runs (§3.3 rule 1)", () => {
  /** A record as the hook writes it (`session-hooks.ts`), written at `atSec`. */
  const rec = (dir: string, harness: string, session: string, pids: number[], atSec: number, extra: Record<string, string> = {}) => {
    mkdirSync(dir, { recursive: true });
    const p = join(dir, `${harness}.${session}.json`);
    writeFileSync(p, JSON.stringify({ v: 1, harness, event: extra.event ?? '', source: extra.source ?? '', session, pids, at: atSec }) + '\n');
    utimesSync(p, atSec, atSec);
    return p;
  };
  const nowSec = Math.floor(Date.now() / 1000);

  it('agy started by hand outside herdr: linked by its own hook, follows /new, never takes its in-process subagent #OV-2', async () => {
    const base = tmp();
    const agyHome = join(base, 'agy-home');
    const app = join(base, 'app');
    const records = join(base, 'records');
    mkdirSync(app, { recursive: true });
    const ag1 = '44444444-4444-4444-8444-111111111111';
    const ag2 = '44444444-4444-4444-8444-222222222222';
    const sub = '44444444-4444-4444-8444-333333333333';
    const writeAgy = (id: string, line: unknown) => {
      const logs = join(agyHome, 'brain', id, '.system_generated', 'logs');
      mkdirSync(logs, { recursive: true });
      writeFileSync(join(logs, 'transcript.jsonl'), JSON.stringify(line) + '\n');
    };
    writeAgy(ag1, { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' });
    writeAgy(ag2, { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: '<USER_REQUEST>\nnew\n</USER_REQUEST>' });
    writeAgy(sub, { step_index: 0, source: 'SUBAGENT', type: 'SYSTEM_MESSAGE', isSubagent: true, parentConversationId: ag2, content: 'sub' });
    const fakes: FakeProc[] = [
      { pid: 30, ppid: 1, startSec: T - 80, command: '/Applications/iTerm.app/Contents/MacOS/iTerm2' },
      { pid: 31, ppid: 30, startSec: T - 70, command: '-zsh' },
      { pid: 204, ppid: 31, startSec: T + 4, command: 'agy' },
    ];
    const d = new Discovery({ claudeConfigDirs: [], codexHomes: [], agyHomes: [agyHome], herdr: 'off', ps: () => psText(fakes), home: base, cwdRoots: [base], openFiles: (pid) => (pid === 204 ? { cwd: app, files: [] } : undefined), hookRecords: records });
    const get = async () => new Map((await d.scan()).map((l) => [l.pid, l.entry])).get(204);
    // No hook yet: no session id, nothing guessed.
    expect(await get()).toMatchObject({ bound: false });
    // Its first model call: the hook (run by a shell agy started) names the conversation.
    rec(records, 'agy', ag1, [9001, 204, 31, 30], nowSec - 30, { event: 'PreInvocation' });
    expect(await get()).toMatchObject({ bound: true, nativeId: ag1, cwd: '~/app' });
    // /new, and its first model call: the new conversation.
    rec(records, 'agy', ag2, [9002, 204, 31, 30], nowSec - 20, { event: 'PreInvocation' });
    expect(await get()).toMatchObject({ bound: true, nativeId: ag2 });
    // Its subagent's model call (in the same process, later): still the conversation it runs.
    rec(records, 'agy', sub, [9003, 204, 31, 30], nowSec - 10, { event: 'PreInvocation' });
    expect(await get()).toMatchObject({ bound: true, nativeId: ag2 });
  });

  it('Codex on a shared app-server after /new: the server holds the old and the new conversation in the cwd; its SessionStart hook says which the TUI entered last #OV-2', async () => {
    const base = tmp();
    const codexHome = join(base, 'codex-home');
    const app = join(base, 'app');
    const records = join(base, 'records');
    mkdirSync(app, { recursive: true });
    const dayDir = join(codexHome, 'sessions', '2026', '12', '11');
    mkdirSync(dayDir, { recursive: true });
    const start = nowSec - 1000;
    const writeRollout = (id: string, metaSec: number, mtimeSec: number) => {
      const p = join(dayDir, `rollout-${id}.jsonl`);
      const lines = [
        { timestamp: new Date(metaSec * 1000).toISOString(), type: 'session_meta', payload: { id, cwd: app, timestamp: new Date(metaSec * 1000).toISOString(), originator: 'codex-tui' } },
        { timestamp: new Date((metaSec + 1) * 1000).toISOString(), type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
      ];
      writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
      utimesSync(p, mtimeSec, mtimeSec);
      return p;
    };
    const id = (n: number) => `01a27000-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`;
    const first = writeRollout(id(1), start + 1, nowSec - 300);
    const fakes: FakeProc[] = [
      { pid: 20, ppid: 1, startSec: start - 90, command: '-zsh' },
      { pid: 21, ppid: 1, startSec: start - 90, command: '-zsh' },
      { pid: 401, ppid: 20, startSec: start, command: 'codex' },
      { pid: 500, ppid: 1, tty: null, startSec: start - 3 * 86400, command: '/home/u/.codex/packages/app-server-daemon/releases/0.175.0/bin/codex app-server --listen unix:// --managed-daemon' },
    ];
    let held = [first];
    const opts: ConstructorParameters<typeof Discovery>[0] = {
      claudeConfigDirs: [],
      codexHomes: [codexHome],
      agyHomes: [],
      herdr: 'off',
      ps: () => psText(fakes),
      home: base,
      cwdRoots: [base],
      openFiles: (pid) => (pid === 500 ? { files: held } : { cwd: app, files: [] }),
      codexServerLinks: (clients) => new Map(clients.map((c) => [c, [500]])),
      hookRecords: records,
    };
    const d = new Discovery(opts);
    const get = async (pid = 401) => new Map((await d.scan()).map((l) => [l.pid, l.entry])).get(pid);
    // An observer without the hooks, beside it: the released behaviour.
    const without = new Discovery({ ...opts, hookRecords: join(base, 'none') });
    const getWithout = async () => new Map((await without.scan()).map((l) => [l.pid, l.entry])).get(401);
    // The server ran the hook (its own child, its own environment): the record is the server's.
    rec(records, 'codex', id(1), [9100, 500], start + 2, { event: 'SessionStart', source: 'startup' });
    expect(await get()).toMatchObject({ bound: true, nativeId: id(1) });
    expect(await getWithout()).toMatchObject({ bound: true, nativeId: id(1) });
    // /new and a first message: a second conversation, born long after the TUI; the server keeps both loaded.
    const second = writeRollout(id(2), nowSec - 100, nowSec - 5);
    held = [first, second];
    // Without the hook's word the two can't be told apart: the pane is not linked (the limit this removes).
    for (let i = 0; i < 2; i++) expect(await getWithout()).toMatchObject({ bound: false });
    rec(records, 'codex', id(2), [9101, 500], nowSec - 100, { event: 'SessionStart', source: 'clear' });
    for (let i = 0; i < 2; i++) expect(await get()).toMatchObject({ bound: true, nativeId: id(2) });
    // /resume of the first and a message there: entered last again.
    rec(records, 'codex', id(1), [9102, 500], nowSec - 2, { event: 'SessionStart', source: 'resume' });
    expect(await get()).toMatchObject({ bound: true, nativeId: id(1) });

    // A second TUI on that server in that cwd, with its own conversation: a later /new could be either's, so the hook
    // gives neither that one (never a guess between two).
    fakes.push({ pid: 402, ppid: 21, startSec: start + 600, command: 'codex' });
    const own = writeRollout(id(3), start + 601, nowSec - 50);
    const third = writeRollout(id(4), nowSec - 40, nowSec - 1);
    held = [first, second, own, third];
    rec(records, 'codex', id(3), [9103, 500], start + 602, { source: 'startup' });
    rec(records, 'codex', id(4), [9104, 500], nowSec - 1, { source: 'clear' });
    const m = new Map((await d.scan()).map((l) => [l.pid, l.entry]));
    expect(m.get(401)?.nativeId === id(4) && m.get(401)?.bound).toBeFalsy();
    expect(m.get(402)?.nativeId === id(4) && m.get(402)?.bound).toBeFalsy();
  });

  it('Claude Code without a registry file: its SessionStart hook links it, /clear moves it to the new session, and a claude run under it never speaks for it #OV-2', async () => {
    const base = tmp();
    const c = claudeDir(base);
    const app = join(base, 'app');
    const records = join(base, 'records');
    mkdirSync(app, { recursive: true });
    const cc1 = '55555555-5555-4555-8555-111111111111';
    const cc2 = '55555555-5555-4555-8555-222222222222';
    const cc3 = '55555555-5555-4555-8555-333333333333';
    for (const [id, text] of [[cc1, 'hi'], [cc2, 'after clear'], [cc3, 'inner']] as const) c.transcript(app, id, [{ type: 'user', message: { content: text }, uuid: `u-${id}` }]);
    const fakes: FakeProc[] = [
      { pid: 30, ppid: 1, startSec: T - 80, command: 'tmux' },
      { pid: 31, ppid: 30, startSec: T - 70, command: '-zsh' },
      { pid: 301, ppid: 31, startSec: T, command: 'claude' },
    ];
    const d = new Discovery({ claudeConfigDirs: [c.dir], codexHomes: [], agyHomes: [], herdr: 'off', ps: () => psText(fakes), home: base, cwdRoots: [base], openFiles: (pid) => (pid === 301 ? { cwd: app, files: [] } : undefined), hookRecords: records });
    const get = async () => new Map((await d.scan()).map((l) => [l.pid, l.entry])).get(301);
    expect(await get()).toMatchObject({ bound: false });
    rec(records, 'claude-code', cc1, [9200, 301, 31, 30], nowSec - 30, { event: 'SessionStart', source: 'startup' });
    expect(await get()).toMatchObject({ bound: true, nativeId: cc1, cwd: '~/app' });
    rec(records, 'claude-code', cc2, [9201, 301, 31, 30], nowSec - 20, { event: 'SessionStart', source: 'clear' });
    expect(await get()).toMatchObject({ bound: true, nativeId: cc2 });
    // `claude -p` run by its Bash tool (a shell between): that one's session, not the outer's.
    fakes.push({ pid: 303, ppid: 301, tty: null, startSec: nowSec - 15, command: '/bin/zsh -c claude -p hi' }, { pid: 302, ppid: 303, tty: null, startSec: nowSec - 15, command: 'claude -p hi' });
    rec(records, 'claude-code', cc3, [9202, 302, 303, 301, 31, 30], nowSec - 10, { event: 'SessionStart', source: 'startup' });
    expect(await get()).toMatchObject({ bound: true, nativeId: cc2 });
    // A record whose processes are all gone is deleted.
    const gone = rec(records, 'claude-code', '55555555-5555-4555-8555-444444444444', [77777], nowSec - 120);
    await get();
    expect(existsSync(gone)).toBe(false);
  });
});
