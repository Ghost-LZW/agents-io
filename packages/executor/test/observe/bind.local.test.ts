import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Binder, type BindCandidate, type BindFiles, type BindProc, type Binding } from '../../src/observe/bind.js';
import { ancestry, argvSessionId, Discovery, harnessOf, isAgentsIo, parsePs, parseUtcStart, type PsRow } from '../../src/observe/discover.js';
import { claudeDir, lstart, psText, tmp, type FakeProc } from './helpers.js';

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
    // Two candidates for one process: unbound too.
    expect(view(new Binder().round([proc(1)], files({}, [cand('K', T + 3), cand('L', T + 4)])).get(proc(1).owner))).toBe(
      `unbound: 2 conversations in ${CWD} could be its: can't tell them apart`,
    );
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
    // A conversation that started long after the process: whose it is can't be told.
    expect(view(new Binder().round([proc(1)], files({}, [cand('L', T + 600)])).get(proc(1).owner))).toBe("unbound: its conversation did not start with it: can't tell whose it is");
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

  it('Codex disambiguation: binds by open rollout fd, resume argv, or sole startup-matched session_meta active after later rollouts; stays unbound with actionable note when ambiguous', async () => {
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

    // In `app2`: idB1 started +1s after pid 302, but idB2 (started 1h later) was modified MORE recently -> ambiguous!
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
    expect(byPid.get(302)).toMatchObject({ bound: false, input: 'pane', note: expect.stringMatching(/can't tell them apart.*codex resume <id>/) });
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

    // Transient herdr outage: agy keeps sticky binding with 'herdr did not answer'.
    herdrAnswers = false;
    const rOutage = new Map((await d.scan()).map((l) => [l.pid, l.entry]));
    expect(rOutage.get(302)).toMatchObject({ bound: true, nativeId: ag1, note: 'herdr did not answer' });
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
});
