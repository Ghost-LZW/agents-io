import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { proveByChild } from '@agents-io/protocol';
import { Discovery, parseUtcStart, type LatestObservedEntry } from '../src/observe/discover.js';
import { proveCallerProcess, type ProofSource, type PsRunner } from '../src/reach-proof.js';
import { tmp } from './helpers.js';
import { claudeDir, lstart, psText } from './observe/helpers.js';

const CLEANUP: Array<() => void> = [];
afterEach(() => {
  for (const fn of CLEANUP.splice(0).reverse()) fn();
});

const LSTART_100 = 'Tue Dec  8 10:00:00 2026';
const LSTART_101 = 'Tue Dec  8 10:00:01 2026';
const LSTART_105 = 'Tue Dec  8 10:00:05 2026';
const LSTART_110 = 'Tue Dec  8 10:00:10 2026';
const LSTART_120 = 'Tue Dec  8 10:00:20 2026';

const SEC_100 = parseUtcStart(LSTART_100)!;
const SEC_105 = parseUtcStart(LSTART_105)!;
const SEC_110 = parseUtcStart(LSTART_110)!;
const SEC_120 = parseUtcStart(LSTART_120)!;

interface FakeProc {
  pid: number;
  ppid: number;
  lstart: string;
  command: string;
}

function makeFakePs(
  procs: readonly FakeProc[],
  opts?: {
    pass2Override?: (chainPids: number[]) => string;
    onCall?: (args: string[], env: Readonly<Record<string, string>>) => void;
  },
): PsRunner {
  return (args, env) => {
    opts?.onCall?.(args, env);
    if (args[0] === '-U' && args[2] === '-o' && args[3] === 'pid=,ppid=,lstart=') {
      return procs.map((p) => `${p.pid} ${p.ppid} ${p.lstart}`).join('\n');
    }
    if (args[0] === '-ww' && args[2] === 'pid=,lstart=,command=' && args[3] === '-p') {
      const pids = args[4]!.split(',').map(Number);
      if (opts?.pass2Override) return opts.pass2Override(pids);
      const byPid = new Map(procs.map((p) => [p.pid, p]));
      return pids
        .map((pid) => byPid.get(pid))
        .filter((p): p is FakeProc => p !== undefined)
        .map((p) => `${p.pid} ${p.lstart} ${p.command}`)
        .join('\n');
    }
    throw new Error(`unexpected ps args: ${args.join(' ')}`);
  };
}

function makeSource(init: {
  entries?: LatestObservedEntry[];
  hidden?: string[];
  lastScanAt?: number;
  scanRev?: number;
  rescan?: (s: {
    entries: LatestObservedEntry[];
    hidden: Set<string>;
    lastScanAt: number;
    scanRev: number;
  }) => Promise<void> | void;
}): ProofSource {
  const state = {
    entries: init.entries ?? [],
    hidden: new Set(init.hidden ?? []),
    lastScanAt: init.lastScanAt ?? (SEC_120 + 60) * 1000,
    scanRev: init.scanRev ?? 1,
  };
  return {
    latestEntries: () => state.entries,
    hiddenHostedOwners: () => state.hidden,
    lastScanAt: () => state.lastScanAt,
    scanRev: () => state.scanRev,
    ...(init.rescan
      ? {
          rescan: async () => {
            await init.rescan!(state);
          },
        }
      : {}),
  };
}

describe('Process proof (reach-proof) & proveByChild #RF-18', () => {
  it('invokes two-pass ps with LC_ALL=C TZ=UTC and attributes to observed ancestor ignoring caller P itself #RF-18', async () => {
    const nonce = `aioc_${'a'.repeat(32)}`;
    const calls: Array<{ args: string[]; env: Readonly<Record<string, string>> }> = [];
    const ps = makeFakePs(
      [
        { pid: 10, ppid: 1, lstart: LSTART_100, command: 'claude' },
        { pid: 20, ppid: 10, lstart: LSTART_105, command: '/bin/zsh -c aio whoami' },
        // P itself IS an aio process; strict ancestor guard must NOT reject P itself.
        { pid: 30, ppid: 20, lstart: LSTART_110, command: 'node /usr/local/bin/aio whoami' },
        { pid: 40, ppid: 30, lstart: LSTART_120, command: `/bin/sh -c trap ... _ ${nonce}` },
      ],
      { onCall: (args, env) => calls.push({ args, env }) },
    );
    const source = makeSource({
      entries: [
        { owner: `pid:10:${SEC_100}`, ref: 'obs_10', kind: 'claude-code', bound: true, nativeId: 'sess-10', blocked: false },
      ],
      scanRev: 7,
    });

    const res = await proveCallerProcess(40, nonce, source, { ps, uid: 501 });
    expect(res).toEqual({
      ok: true,
      ref: 'obs_10',
      nativeId: 'sess-10',
      kind: 'claude-code',
      anchor: `pid:10:${SEC_100}`,
      scanRev: 7,
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.args).toEqual(['-U', '501', '-o', 'pid=,ppid=,lstart=']);
    expect(calls[0]!.env).toMatchObject({ LC_ALL: 'C', TZ: 'UTC' });
    expect(calls[1]!.args).toEqual(['-ww', '-o', 'pid=,lstart=,command=', '-p', '40,30,20,10']);
    expect(calls[1]!.env).toMatchObject({ LC_ALL: 'C', TZ: 'UTC' });
  });

  it('defeats two-pass PID reuse, injected newline rows, missing/substring nonces, and ppid<=1 #RF-18', async () => {
    const nonce = `aioc_${'b'.repeat(32)}`;
    const baseProcs: FakeProc[] = [
      { pid: 10, ppid: 1, lstart: LSTART_100, command: 'claude' },
      { pid: 30, ppid: 10, lstart: LSTART_110, command: 'aio tell' },
      { pid: 40, ppid: 30, lstart: LSTART_120, command: `/bin/sh -c script _ ${nonce}` },
    ];
    const source = makeSource({
      entries: [
        { owner: `pid:10:${SEC_100}`, ref: 'obs_10', kind: 'claude-code', bound: true, nativeId: 'sess-10', blocked: false },
      ],
    });

    // 1. PID reuse between Pass 1 and Pass 2 (different lstart on pid 10)
    const reusePs = makeFakePs(baseProcs, {
      pass2Override: () => [
        `40 ${LSTART_120} /bin/sh -c script _ ${nonce}`,
        `30 ${LSTART_110} aio tell`,
        `10 ${LSTART_101} claude`,
      ].join('\n'),
    });
    expect(await proveCallerProcess(40, nonce, source, { ps: reusePs, uid: 501 })).toMatchObject({
      ok: false,
      code: 'unproven',
      retryable: false,
    });

    // 2. Injected newline spoofing a duplicate row for a chain PID
    const injectedPs = makeFakePs(baseProcs, {
      pass2Override: () => [
        `40 ${LSTART_120} evil`,
        `40 ${LSTART_120} /bin/sh -c script _ ${nonce}`,
        `30 ${LSTART_110} aio tell`,
        `10 ${LSTART_100} claude`,
      ].join('\n'),
    });
    expect(await proveCallerProcess(40, nonce, source, { ps: injectedPs, uid: 501 })).toMatchObject({
      ok: false,
      code: 'unproven',
      retryable: false,
    });

    // 3. Nonce must be a whitespace-delimited token (not a substring)
    const substringPs = makeFakePs([
      { pid: 10, ppid: 1, lstart: LSTART_100, command: 'claude' },
      { pid: 30, ppid: 10, lstart: LSTART_110, command: 'aio tell' },
      { pid: 40, ppid: 30, lstart: LSTART_120, command: `/bin/sh -c script _ prefix${nonce}` },
    ]);
    expect(await proveCallerProcess(40, nonce, source, { ps: substringPs, uid: 501 })).toMatchObject({
      ok: false,
      code: 'unproven',
    });

    // 4. Child detached to init (ppid <= 1) -> unproven
    const initChildPs = makeFakePs([
      { pid: 40, ppid: 1, lstart: LSTART_120, command: `/bin/sh -c script _ ${nonce}` },
    ]);
    expect(await proveCallerProcess(40, nonce, source, { ps: initChildPs, uid: 501 })).toMatchObject({
      ok: false,
      code: 'unproven',
    });
  });

  it('attributes strictly to the caller pane among two panes and prefers nearest nested observed harness #RF-18', async () => {
    const nonce = `aioc_${'c'.repeat(32)}`;
    // Two panes: pane A (pid 10, claude-code) has nested codex (pid 15). Pane B (pid 100, claude-code) is unrelated.
    const ps = makeFakePs([
      { pid: 10, ppid: 1, lstart: LSTART_100, command: 'claude' },
      { pid: 15, ppid: 10, lstart: LSTART_105, command: 'codex' },
      { pid: 20, ppid: 15, lstart: LSTART_110, command: 'aio whoami' },
      { pid: 21, ppid: 20, lstart: LSTART_120, command: `/bin/sh -c trap _ ${nonce}` },
      { pid: 100, ppid: 1, lstart: LSTART_100, command: 'claude' },
      { pid: 101, ppid: 100, lstart: LSTART_110, command: 'aio whoami' },
      { pid: 102, ppid: 101, lstart: LSTART_120, command: `/bin/sh -c trap _ ${nonce}` },
    ]);
    const source = makeSource({
      entries: [
        { owner: `pid:10:${SEC_100}`, ref: 'obs_10', kind: 'claude-code', bound: true, nativeId: 'sess-10', blocked: false },
        { owner: `pid:15:${SEC_105}`, ref: 'obs_15', kind: 'codex', bound: true, nativeId: 'sess-15', blocked: false },
        { owner: `pid:100:${SEC_100}`, ref: 'obs_100', kind: 'claude-code', bound: true, nativeId: 'sess-100', blocked: false },
      ],
    });

    // Caller under nested codex in pane A gets obs_15 (nearest), never obs_10 or obs_100.
    expect(await proveCallerProcess(21, nonce, source, { ps, uid: 501 })).toMatchObject({
      ok: true,
      ref: 'obs_15',
      nativeId: 'sess-15',
      kind: 'codex',
      anchor: `pid:15:${SEC_105}`,
    });

    // Caller in pane B gets obs_100, never obs_10 or obs_15.
    expect(await proveCallerProcess(102, nonce, source, { ps, uid: 501 })).toMatchObject({
      ok: true,
      ref: 'obs_100',
      nativeId: 'sess-100',
      kind: 'claude-code',
      anchor: `pid:100:${SEC_100}`,
    });
  });

  it('rejects hosted ancestors (aio, hold-daemon, codex app-server, launched pane & hiddenHostedOwners) including between P and H #RF-18', async () => {
    const nonce = `aioc_${'d'.repeat(32)}`;
    const source = makeSource({
      entries: [
        { owner: `pid:10:${SEC_100}`, ref: 'obs_10', kind: 'claude-code', bound: true, nativeId: 'sess-10', blocked: false },
      ],
      hidden: [`pid:50:${SEC_105}`],
    });

    const hostedCommands = [
      'aio run worker',
      '/usr/local/bin/aio-hold --pid 1',
      'node /app/hold-daemon.js',
      'codex app-server --listen unix:///tmp/codex.sock',
      'node /usr/lib/node_modules/@openai/codex/bin/codex.js app-server',
    ];

    for (const cmd of hostedCommands) {
      const ps = makeFakePs([
        { pid: 10, ppid: 1, lstart: LSTART_100, command: 'claude' },
        // Hosted supervisor sits between P (pid 30) and observed H (pid 10)
        { pid: 20, ppid: 10, lstart: LSTART_105, command: cmd },
        { pid: 30, ppid: 20, lstart: LSTART_110, command: 'aio tell' },
        { pid: 40, ppid: 30, lstart: LSTART_120, command: `/bin/sh -c trap _ ${nonce}` },
      ]);
      expect(await proveCallerProcess(40, nonce, source, { ps, uid: 501 })).toMatchObject({
        ok: false,
        code: 'hosted',
        retryable: false,
      });
    }

    // Launched pane owner from hiddenHostedOwners() (execve'd from multiplexer tab with no aio ancestor)
    const panePs = makeFakePs([
      { pid: 50, ppid: 1, lstart: LSTART_105, command: 'claude --session-id uuid-pane' },
      { pid: 51, ppid: 50, lstart: LSTART_110, command: 'aio whoami' },
      { pid: 52, ppid: 51, lstart: LSTART_120, command: `/bin/sh -c trap _ ${nonce}` },
    ]);
    expect(await proveCallerProcess(52, nonce, source, { ps: panePs, uid: 501 })).toMatchObject({
      ok: false,
      code: 'hosted',
      retryable: false,
    });

    // Verify Discovery.hiddenHostedOwners() populates launched pane and bind-hidden entries
    const dir = tmp('aio-disc-hidden-');
    CLEANUP.push(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(dir, { recursive: true });
    const c = claudeDir(dir);
    const paneUuid = '11111111-1111-4111-8111-111111111111';
    const drivenUuid = '22222222-2222-4222-8222-222222222222';
    c.registry(52, { sessionId: drivenUuid, cwd: dir, procStartSec: SEC_105 });
    c.transcript(dir, drivenUuid, [{ type: 'user', timestamp: new Date(SEC_105 * 1000).toISOString(), message: { role: 'user', content: 'hi' } }]);
    const disc = new Discovery({
      claudeConfigDirs: [c.dir],
      herdr: 'off',
      cwdRoots: [dir],
      excluded: () => [`claude-code:${drivenUuid}`],
      launched: () => [{ id: `claude-code:${paneUuid}`, pid: 50, startSec: SEC_105 }],
      ps: () =>
        psText([
          { pid: 5, ppid: 1, tty: null, startSec: SEC_100, command: 'aio-exec run' },
          { pid: 50, ppid: 1, startSec: SEC_105, command: `claude --session-id ${paneUuid}` },
          // agents-io runs it (ancestry under aio-exec)
          { pid: 51, ppid: 5, startSec: SEC_105, command: 'claude' },
          // agents-io drives this session (excluded id via registry without --resume/--session-id)
          { pid: 52, ppid: 1, startSec: SEC_105, command: 'claude' },
        ]),
    });
    await disc.scan();
    expect(disc.hiddenHostedOwners().has(`pid:50:${SEC_105}`)).toBe(true);
    expect(disc.hiddenHostedOwners().has(`pid:51:${SEC_105}`)).toBe(true);
    expect(disc.hiddenHostedOwners().has(`pid:52:${SEC_105}`)).toBe(true);
    expect(disc.liveOwners().has(`pid:50:${SEC_105}`)).toBe(true);
    // Decision 68: the terminal agents-io started in a tab is listed as every terminal is, bound to the conversation it
    // was launched on (the host tells it runs from this list); a proof from inside it still says hosted (above).
    expect(disc.latestEntries()).toEqual([expect.objectContaining({ owner: `pid:50:${SEC_105}`, bound: true, nativeId: paneUuid })]);
  });

  it('enforces the 30-hop MAX_ANCESTOR_HOPS bound above caller P #RF-18', async () => {
    const nonce = `aioc_${'1'.repeat(32)}`;
    // Build chain: pid 1000 (hop 31) -> pid 1001 (hop 30) -> ... -> pid 1030 (hop 1) -> pid 1031 (P) -> pid 1032 (child)
    const procs: FakeProc[] = [{ pid: 1000, ppid: 1, lstart: LSTART_100, command: 'claude' }];
    for (let pid = 1001; pid <= 1030; pid++) {
      procs.push({ pid, ppid: pid - 1, lstart: LSTART_100, command: pid === 1001 ? 'claude' : 'zsh' });
    }
    procs.push({ pid: 1031, ppid: 1030, lstart: LSTART_110, command: 'aio whoami' });
    procs.push({ pid: 1032, ppid: 1031, lstart: LSTART_120, command: `/bin/sh -c trap _ ${nonce}` });
    const ps = makeFakePs(procs);

    // Hop 30 (pid 1001) is within MAX_ANCESTOR_HOPS=30 -> succeeds
    const source30 = makeSource({
      entries: [
        { owner: `pid:1001:${SEC_100}`, ref: 'obs_30', kind: 'claude-code', bound: true, nativeId: 'sess-30', blocked: false },
      ],
    });
    expect(await proveCallerProcess(1032, nonce, source30, { ps, uid: 501 })).toMatchObject({
      ok: true,
      ref: 'obs_30',
      nativeId: 'sess-30',
      anchor: `pid:1001:${SEC_100}`,
    });

    // Hop 31 (pid 1000) is beyond MAX_ANCESTOR_HOPS=30 -> unmapped
    const source31 = makeSource({
      entries: [
        { owner: `pid:1000:${SEC_100}`, ref: 'obs_31', kind: 'claude-code', bound: true, nativeId: 'sess-31', blocked: false },
      ],
    });
    expect(await proveCallerProcess(1032, nonce, source31, { ps, uid: 501 })).toMatchObject({
      ok: false,
      code: 'unmapped',
      retryable: false,
    });
  });

  it('propagates unbound transient vs permanently blocked notes, rescans once when stale/unmapped, and reports unmapped #RF-18', async () => {
    const nonce = `aioc_${'e'.repeat(32)}`;
    const ps = makeFakePs([
      { pid: 10, ppid: 1, lstart: LSTART_100, command: 'agy' },
      { pid: 20, ppid: 10, lstart: LSTART_110, command: 'aio whoami' },
      { pid: 30, ppid: 20, lstart: LSTART_120, command: `/bin/sh -c trap _ ${nonce}` },
    ]);

    // 1. Transient unbound -> retryable: true
    const transientSource = makeSource({
      entries: [
        { owner: `pid:10:${SEC_100}`, ref: 'obs_10', kind: 'claude-code', bound: false, blocked: false, note: 'no registry file yet' },
      ],
    });
    expect(await proveCallerProcess(30, nonce, transientSource, { ps, uid: 501 })).toEqual({
      ok: false,
      code: 'unbound',
      message: 'no registry file yet',
      retryable: true,
    });

    // 2. Permanently blocked (e.g. agy outside herdr) -> retryable: false
    const blockedSource = makeSource({
      entries: [
        { owner: `pid:10:${SEC_100}`, ref: 'obs_10', kind: 'agy', bound: false, blocked: true, note: 'agy outside herdr has no session id' },
      ],
    });
    expect(await proveCallerProcess(30, nonce, blockedSource, { ps, uid: 501 })).toEqual({
      ok: false,
      code: 'unbound',
      message: 'agy outside herdr has no session id',
      retryable: false,
    });

    // 3. Rescans once when scan predates A1 (or unmapped)
    let rescans = 0;
    const staleSource = makeSource({
      entries: [],
      lastScanAt: (SEC_105 - 1) * 1000,
      scanRev: 1,
      rescan: (s) => {
        rescans += 1;
        s.entries = [
          { owner: `pid:10:${SEC_100}`, ref: 'obs_10', kind: 'agy', bound: true, nativeId: 'agy-1', blocked: false },
        ];
        s.scanRev = 2;
        s.lastScanAt = SEC_120 * 1000;
      },
    });
    expect(await proveCallerProcess(30, nonce, staleSource, { ps, uid: 501 })).toEqual({
      ok: true,
      ref: 'obs_10',
      nativeId: 'agy-1',
      kind: 'agy',
      anchor: `pid:10:${SEC_100}`,
      scanRev: 2,
    });
    expect(rescans).toBe(1);

    // 3b. scanPredatesA1 triggers rescan when walk.outcome === 'matched' at same-second boundary (lastAt = a1StartSec*1000 + 250)
    let matchedSameSecRescans = 0;
    const sameSecMatchedSource = makeSource({
      entries: [
        { owner: `pid:10:${SEC_100}`, ref: 'obs_10', kind: 'agy', bound: false, blocked: true, note: 'stale blocked note' },
      ],
      lastScanAt: SEC_100 * 1000 + 250,
      scanRev: 3,
      rescan: (s) => {
        matchedSameSecRescans += 1;
        s.entries = [
          { owner: `pid:10:${SEC_100}`, ref: 'obs_10', kind: 'agy', bound: true, nativeId: 'agy-same-sec', blocked: false },
        ];
        s.scanRev = 4;
        s.lastScanAt = (SEC_100 + 1) * 1000;
      },
    });
    expect(await proveCallerProcess(30, nonce, sameSecMatchedSource, { ps, uid: 501 })).toEqual({
      ok: true,
      ref: 'obs_10',
      nativeId: 'agy-same-sec',
      kind: 'agy',
      anchor: `pid:10:${SEC_100}`,
      scanRev: 4,
    });
    expect(matchedSameSecRescans).toBe(1);

    // 3c. Strictly post-A1 scan ((a1StartSec + 1) * 1000) with bound matched entry does NOT rescan
    let noRescanCount = 0;
    const postSecBoundSource = makeSource({
      entries: [
        { owner: `pid:10:${SEC_100}`, ref: 'obs_10', kind: 'agy', bound: true, nativeId: 'agy-ready', blocked: false },
      ],
      lastScanAt: (SEC_100 + 1) * 1000,
      scanRev: 5,
      rescan: () => {
        noRescanCount += 1;
      },
    });
    expect(await proveCallerProcess(30, nonce, postSecBoundSource, { ps, uid: 501 })).toMatchObject({
      ok: true,
      nativeId: 'agy-ready',
      scanRev: 5,
    });
    expect(noRescanCount).toBe(0);

    // 3d. Transient unbound matched entry (!bound && !blocked) rescans even when scan is strictly after A1's second
    let transientRescans = 0;
    const transientRescanSource = makeSource({
      entries: [
        { owner: `pid:10:${SEC_100}`, ref: 'obs_10', kind: 'claude-code', bound: false, blocked: false, note: 'starting: no transcript yet' },
      ],
      lastScanAt: (SEC_100 + 5) * 1000,
      scanRev: 6,
      rescan: (s) => {
        transientRescans += 1;
        s.entries = [
          { owner: `pid:10:${SEC_100}`, ref: 'obs_10', kind: 'claude-code', bound: true, nativeId: 'claude-bound-after-rescan', blocked: false },
        ];
        s.scanRev = 7;
      },
    });
    expect(await proveCallerProcess(30, nonce, transientRescanSource, { ps, uid: 501 })).toEqual({
      ok: true,
      ref: 'obs_10',
      nativeId: 'claude-bound-after-rescan',
      kind: 'claude-code',
      anchor: `pid:10:${SEC_100}`,
      scanRev: 7,
    });
    expect(transientRescans).toBe(1);

    // 4. Plain shell with no observed ancestor -> unmapped; strictAncestors.length === 0 does not rescan
    const plainPs = makeFakePs([
      { pid: 20, ppid: 1, lstart: LSTART_110, command: 'zsh' },
      { pid: 30, ppid: 20, lstart: LSTART_120, command: `/bin/sh -c trap _ ${nonce}` },
    ]);
    let zeroAncRescans = 0;
    expect(
      await proveCallerProcess(
        30,
        nonce,
        makeSource({
          entries: [],
          lastScanAt: 0,
          rescan: () => {
            zeroAncRescans += 1;
          },
        }),
        { ps: plainPs, uid: 501 },
      ),
    ).toMatchObject({
      ok: false,
      code: 'unmapped',
      retryable: false,
    });
    expect(zeroAncRescans).toBe(0);
  });

  it('proveByChild exposes nonce in live child argv and terminates cleanly without leaking sleep #RF-18', async () => {
    const nonce = `aioc_${'f'.repeat(32)}`;
    let observedPid = 0;
    let observedCmd = '';

    const answer = await proveByChild(async (op, body) => {
      if (op === 'session.challenge') {
        return { nonce, ttlMs: 10_000 };
      }
      if (op === 'session.prove') {
        const req = body as { nonce: string; pid: number };
        observedPid = req.pid;
        observedCmd = execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(req.pid)], {
          encoding: 'utf8',
          env: { LC_ALL: 'C', TZ: 'UTC', PATH: process.env.PATH ?? '/usr/bin:/bin' },
        }).trim();
        return { session: 'observe:m1/s1', agent: 'observe', machine: 'box', scope: 'session', isolated: false };
      }
      throw new Error(`unexpected op ${op}`);
    });

    expect(answer).toMatchObject({ session: 'observe:m1/s1' });
    expect(observedPid).toBeGreaterThan(0);
    expect(observedCmd.split(/\s+/)).toContain(nonce);

    // Child process must already be dead immediately after proveByChild returns
    expect(() => process.kill(observedPid, 0)).toThrow();

    // Also verify clean termination when session.prove throws
    let errPid = 0;
    await expect(
      proveByChild(async (op, body) => {
        if (op === 'session.challenge') return { nonce, ttlMs: 10_000 };
        errPid = (body as { pid: number }).pid;
        throw new Error('prove rejected');
      }),
    ).rejects.toThrow('prove rejected');
    expect(errPid).toBeGreaterThan(0);
    expect(() => process.kill(errPid, 0)).toThrow();
  });
});
