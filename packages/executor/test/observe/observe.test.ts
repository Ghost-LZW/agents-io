import { copyFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Binder, type BindCandidate, type BindFiles, type BindProc } from '../../src/observe/bind.js';
import { observeCommand } from '../../src/observe/cli.js';
import { Discovery } from '../../src/observe/discover.js';
import { claudeDir, fixture, psText, tmp } from './helpers.js';

/*
 * The observe-only invariants of increment 1a (docs/INVARIANTS.md OV-1, OV-2). Every path the
 * observer hands to the synchronous `node:fs` calls that open, read, stat or list, and every program
 * it runs, is recorded through a spy on the modules themselves; the promise APIs (`node:fs/promises`,
 * `fs.promises`) fail the test when called at all, since the observer has no use for them.
 */

const spy = vi.hoisted(() => ({ paths: [] as string[], runs: [] as { cmd: string; args: string[]; env?: Record<string, string | undefined> }[], ps: '' }));

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const wrapped: Record<string, unknown> = { ...real };
  for (const name of ['openSync', 'open', 'readFileSync', 'readFile', 'statSync', 'lstatSync', 'existsSync', 'readdirSync', 'opendirSync', 'realpathSync', 'accessSync', 'watch', 'watchFile', 'createReadStream'] as const) {
    const fn = real[name] as (...a: unknown[]) => unknown;
    wrapped[name] = (...a: unknown[]) => {
      if (typeof a[0] === 'string' || a[0] instanceof URL || Buffer.isBuffer(a[0])) spy.paths.push(String(a[0]));
      return fn(...a);
    };
  }
  (wrapped.realpathSync as { native?: unknown }).native = real.realpathSync.native;
  wrapped.promises = new Proxy(
    {},
    {
      get: (_t, name) => () => {
        throw new Error(`the observer used fs.promises.${String(name)}`);
      },
    },
  );
  return { ...wrapped, default: wrapped };
});

vi.mock('node:fs/promises', () => {
  const refuse = (name: string) => () => {
    throw new Error(`the observer used node:fs/promises ${name}`);
  };
  const api = Object.fromEntries(['open', 'readFile', 'stat', 'lstat', 'readdir', 'opendir', 'realpath', 'access', 'watch', 'cp', 'copyFile'].map((n) => [n, refuse(n)]));
  return { ...api, default: api };
});

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const execFileSync = (cmd: string, args: string[], opts?: { env?: Record<string, string | undefined> }) => {
    spy.runs.push({ cmd, args, ...(opts?.env ? { env: opts.env } : {}) });
    if (cmd !== 'ps') throw new Error(`unexpected program ${cmd}`);
    return spy.ps;
  };
  // The scan runs `ps` asynchronously (it never holds the event loop): recorded the same way.
  const execFile = (cmd: string, args: string[], opts: unknown, cb?: (err: Error | null, stdout?: string, stderr?: string) => void) => {
    const done = typeof opts === 'function' ? (opts as typeof cb)! : cb!;
    const env = typeof opts === 'object' && opts !== null ? (opts as { env?: Record<string, string | undefined> }).env : undefined;
    spy.runs.push({ cmd, args, ...(env ? { env } : {}) });
    setImmediate(() => (cmd === 'ps' ? done(null, spy.ps, '') : done(new Error(`unexpected program ${cmd}`))));
    return { stdin: null, kill: () => true, on() {
      return this;
    } };
  };
  return { ...real, execFileSync, execFile, default: { ...real, execFileSync, execFile } };
});

const T = 1_796_000_000;
const SESSION = '5b1e0c2a-1111-4c2d-9e3f-0a1b2c3d4e5f';

/** A machine with one hand-started Claude Code (this test process stands in for it, so it is alive), its secrets beside it. */
function machine() {
  const base = tmp();
  const c = claudeDir(base);
  const app = join(base, 'app');
  mkdirSync(app);
  const registry = c.registry(process.pid, { sessionId: SESSION, cwd: app, procStartSec: T, status: 'busy' });
  // The executor's own config: the one other file the observer reads (its cwdRoots bound the list).
  const config = join(base, 'config.json');
  writeFileSync(config, JSON.stringify({ hosts: {}, harnesses: {}, cwdRoots: [base] }));
  const transcript = c.transcript(app, SESSION, []);
  copyFileSync(fixture('typed-turn.jsonl'), transcript);
  const secrets = [
    join(c.dir, 'sessions', `${process.pid}.abcdef12.key`),
    join(c.dir, '.credentials.json'),
    join(c.dir, 'settings.json'),
    join(c.dir, 'settings.local.json'),
    join(app, '.claude', 'settings.local.json'),
  ];
  mkdirSync(join(app, '.claude'));
  for (const s of secrets.slice(1)) writeFileSync(s, '{"secret":"never-read"}');
  spy.ps = psText([
    { pid: 900001, ppid: 1, startSec: T - 60, command: '-zsh' },
    { pid: process.pid, ppid: 900001, startSec: T, command: 'claude --settings /secret/argv-token-xyz --resume ../nope' },
  ]);
  return { base, dir: c.dir, app, registry, transcript, secrets, config };
}

describe('observe-only invariants', () => {
  beforeEach(() => {
    spy.paths.length = 0;
    spy.runs.length = 0;
  });

  it('lists and follows a terminal agent opening only its registry file, its transcript and the executor\'s own config: never a key file, credentials, settings or any process environment #OV-1', async () => {
    const m = machine();
    spy.paths.length = 0;
    const out: string[] = [];
    // The list, then the follow (stopped after its first read).
    expect(await observeCommand({ json: true, configPath: m.config, out: (s) => void out.push(s), discover: { claudeConfigDirs: [m.dir], uid: 501 } })).toBe(0);
    const list = JSON.parse(out[0]!).list;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ bound: true, nativeId: SESSION, state: 'running', input: 'none' });
    const stop = new AbortController();
    stop.abort();
    expect(await observeCommand({ follow: list[0].ref, json: true, configPath: m.config, out: (s) => void out.push(s), signal: stop.signal, discover: { claudeConfigDirs: [m.dir], uid: 501 } })).toBe(0);
    const events = out.slice(1).join('');
    expect(events).toContain('"t":"turn.completed"');

    // Files: the registry file, the transcript and the executor's config; everything else touched is a directory.
    const files = [...new Set(spy.paths)].filter((p) => {
      try {
        return !statSync(p).isDirectory();
      } catch {
        return true;
      }
    });
    expect(files.sort()).toEqual([m.registry, m.transcript, m.config].sort());
    for (const s of m.secrets) expect(spy.paths).not.toContain(s);
    expect(spy.paths.some((p) => p.startsWith('/proc'))).toBe(false);

    // One program: ps of the own uid, without the environment (no `e`), under a scrubbed environment of its own.
    expect(spy.runs).toHaveLength(2);
    for (const r of spy.runs) {
      expect(r.cmd).toBe('ps');
      expect(r.args).toEqual(['-U', '501', '-ww', '-o', 'pid=,ppid=,tty=,lstart=,command=']);
      expect(Object.keys(r.env ?? {}).sort()).toEqual(['LC_ALL', 'PATH', 'TZ']);
    }

    // Nothing of argv, the registry's title, or the account line leaves the observer.
    const all = out.join('');
    for (const never of ['argv-token-xyz', '/secret/', 'a generated title from the conversation', 'acct-0000-fixture-owner', 'org-0000-fixture', 'inbox-token-never-read']) expect(all).not.toContain(never);
  });

  it('discovery never reads a registry file it was not asked for by pid, nor any file of a process it does not list #OV-1', async () => {
    const m = machine();
    const c = claudeDir(m.base);
    // Another process's registry and its key, and a pid that is not Claude Code at all.
    c.registry(4242, { sessionId: 'other', cwd: m.app, procStartSec: T });
    spy.paths.length = 0;
    await new Discovery({ claudeConfigDirs: [m.dir], uid: 501, cwdRoots: [m.base] }).scan();
    expect(spy.paths.filter((p) => p.includes(`${join('sessions', '4242')}`))).toEqual([]);
    expect(spy.paths.filter((p) => p.endsWith('.key'))).toEqual([]);
    expect(spy.paths.filter((p) => p.includes('900001'))).toEqual([]);
  });

  it('discovery never reads Codex auth.json or config.toml when scanning Codex processes #OV-1', async () => {
    const base = tmp();
    const codexHome = join(base, 'codex-home');
    const app = join(base, 'app');
    const dayDir = join(codexHome, 'sessions', '2026', '12', '06');
    mkdirSync(app, { recursive: true });
    mkdirSync(dayDir, { recursive: true });
    const id = '01000000-0000-7000-8000-000000000099';
    const rollout = join(dayDir, `rollout-2026-12-06T10-00-00-${id}.jsonl`);
    writeFileSync(
      rollout,
      [
        JSON.stringify({ timestamp: '2026-12-06T10:00:01.000Z', type: 'session_meta', payload: { id, cwd: app, timestamp: '2026-12-06T10:00:00.500Z', originator: 'codex-tui' } }),
        JSON.stringify({ timestamp: '2026-12-06T10:00:02.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } }),
      ].join('\n') + '\n',
    );
    const authFile = join(codexHome, 'auth.json');
    const cfgFile = join(codexHome, 'config.toml');
    writeFileSync(authFile, '{"token":"never-read"}');
    writeFileSync(cfgFile, 'model = "never-read"\n');
    spy.ps = psText([
      { pid: 900001, ppid: 1, startSec: T - 60, command: '-zsh' },
      { pid: process.pid, ppid: 900001, startSec: T, command: `codex resume ${id}` },
    ]);
    spy.paths.length = 0;
    const list = await new Discovery({
      claudeConfigDirs: [],
      codexHomes: [codexHome],
      uid: 501,
      cwdRoots: [base],
      openFiles: () => ({ cwd: app, files: [rollout] }),
    }).scan();
    expect(list).toHaveLength(1);
    expect(list[0]!.entry).toMatchObject({ kind: 'codex', bound: true, nativeId: id });
    expect(spy.paths).not.toContain(authFile);
    expect(spy.paths).not.toContain(cfgFile);
  });
});

describe('binding without cross-session guessing', () => {
  const T0 = 1_796_000_000;
  const proc = (n: number, extra: Partial<BindProc> = {}): BindProc => ({ owner: `pid:${n}:${T0 + n}`, kind: 'claude-code', startSec: T0 + n, cwd: '/w', ...extra });
  const cand = (id: string, birth: number): BindCandidate => ({ path: `/w/${id}.jsonl`, nativeId: id, birthSec: birth, mtimeSec: birth + 60 });
  const files = (found: Record<string, string>, cands: BindCandidate[]): BindFiles => ({ find: (_p, id) => found[id], exists: () => true, candidates: () => cands });
  const view = (b: ReturnType<Binder['round']>, p: BindProc) => {
    const x = b.get(p.owner)!;
    return !x.listed ? 'hidden' : x.bound ? `bound ${x.nativeId}` : `unbound${x.nativeId ? ` ${x.nativeId}` : ''}`;
  };

  it('an explicit id held by a live process is final: with its file missing it stays unbound, never replaced by a guess, and no one else guesses its id #OV-2', () => {
    const b = new Binder();
    // p holds X, whose file is not where find() looks yet; a fresh Y in p's folder fits p alone, so a guess would take it.
    const p = proc(1, { explicitId: 'X', cwd: '/w' });
    // q, elsewhere, has X's file as its only fitting candidate, and no rival: only X's reservation stops it.
    const q = proc(2, { cwd: '/v' });
    const byCwd: BindFiles = {
      find: () => undefined,
      exists: () => true,
      candidates: (x) => (x.cwd === '/w' ? [cand('Y', T0 + 3)] : [{ ...cand('X', T0 + 4), path: '/v/X.jsonl' }]),
    };
    const r = b.round([p, q], byCwd);
    expect(r.get(p.owner)).toMatchObject({ bound: false, nativeId: 'X', note: 'starting: no transcript yet' });
    expect(r.get(q.owner)).toMatchObject({ bound: false, note: 'no conversation of its own yet' });
    expect([...b.claims.keys()]).toEqual([]);
    // The same files without X held by anyone: q binds X and p (no id) binds Y, so it is the reservation that held them back.
    const { explicitId: _held, ...noId } = p;
    const free = new Binder().round([noId, q], byCwd);
    expect([view(free, noId), view(free, q)]).toEqual(['bound Y', 'bound X']);
    // A live registry file that names no usable id is final as well: Y fits, and is still not guessed.
    const blocked = new Binder().round([{ ...noId, blocked: 'its registry file names no session id' }], byCwd);
    expect(blocked.get(p.owner)).toMatchObject({ bound: false, note: 'its registry file names no session id' });
  });

  it('without an explicit id, exactly one candidate and exactly one process in its window bind; two of either bind nothing #OV-2', () => {
    expect(view(new Binder().round([proc(1)], files({}, [cand('Y', T0 + 3)])), proc(1))).toBe('bound Y');
    expect(view(new Binder().round([proc(1)], files({}, [cand('Y', T0 + 3), cand('Z', T0 + 3)])), proc(1))).toBe('unbound');
    const r = new Binder().round([proc(1), proc(2)], files({}, [cand('Y', T0 + 3)]));
    expect([view(r, proc(1)), view(r, proc(2))]).toEqual(['unbound', 'unbound']);
  });

  it('claims are exclusive: an explicit id takes its file back from a guess; a retired path is never claimed by a guess again #OV-2', () => {
    const b = new Binder();
    const guesser = proc(1);
    b.round([guesser], files({}, [cand('Y', T0 + 3)]));
    expect(b.claims.get('/w/Y.jsonl')).toBe(guesser.owner);
    // A process that holds Y explicitly appears: Y is its, the guesser loses it.
    const holder = proc(9, { explicitId: 'Y', cwd: '/elsewhere' });
    const r = b.round([guesser, holder], files({ Y: '/w/Y.jsonl' }, [cand('Y', T0 + 3)]));
    expect(view(r, holder)).toBe('bound Y');
    expect(view(r, guesser)).toBe('unbound');
    // The holder exits: Y is retired, and the guesser never takes it again.
    const r2 = b.round([guesser], files({}, [cand('Y', T0 + 3)]));
    expect(b.claims.get('/w/Y.jsonl')).toBe('');
    expect(view(r2, guesser)).toBe('unbound');
    // An explicit id still may: `claude --resume Y` in a new process.
    const again = proc(20, { explicitId: 'Y' });
    expect(view(b.round([guesser, again], files({ Y: '/w/Y.jsonl' }, [])), again)).toBe('bound Y');
  });

  it('multiple rollouts in one cwd: with no other process of that kind there, the one written last; with one, only one that started with the process and stayed active after all later ones; unbound otherwise, with the choices #OV-2', () => {
    const p: BindProc = { owner: `pid:10:${T0}`, kind: 'codex', startSec: T0, cwd: '/w' };
    const rival: BindProc = { owner: `pid:11:${T0 + 900}`, kind: 'codex', startSec: T0 + 900, cwd: '/w' };
    const own: BindCandidate = { path: '/w/own.jsonl', nativeId: 'own', birthSec: T0 + 1.5, mtimeSec: T0 + 5000 };
    const laterDone: BindCandidate = { path: '/w/later.jsonl', nativeId: 'later', birthSec: T0 + 2000, mtimeSec: T0 + 3000 };
    const laterNewer: BindCandidate = { path: '/w/newer.jsonl', nativeId: 'newer', birthSec: T0 + 2000, mtimeSec: T0 + 6000 };
    // Sole startup match still written after later rollout finished -> bound.
    const r1 = new Binder().round([p], files({}, [own, laterDone]));
    expect(view(r1, p)).toBe('bound own');
    // Later rollout modified more recently, nobody else there: it is the conversation now (a /new), as sticky binding follows.
    expect(view(new Binder().round([p], files({}, [own, laterNewer])), p)).toBe('bound newer');
    // With another process there that could have written it: stays unbound, and says the choices, the last written first.
    const r2 = new Binder().round([p, rival], files({}, [own, laterNewer]));
    expect(view(r2, p)).toBe('unbound');
    expect(r2.get(p.owner)).toMatchObject({
      bound: false,
      note: expect.stringMatching(/can't tell them apart/),
      candidates: [
        { nativeId: 'newer', lastAt: Math.floor((T0 + 6000) / 60) * 60_000 },
        { nativeId: 'own', lastAt: Math.floor((T0 + 5000) / 60) * 60_000 },
      ],
    });
    // With the rival bound by its own explicit id: nobody else there, the one written last.
    expect(view(new Binder().round([p, { ...rival, explicitId: 'x' }], files({ x: '/w/x.jsonl' }, [own, laterNewer])), p)).toBe('bound newer');
  });
});
