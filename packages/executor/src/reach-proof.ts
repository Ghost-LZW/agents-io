import { execFile } from 'node:child_process';
import { isHostedAncestor, parseUtcStart, PS_TIMEOUT, type LatestObservedEntry } from './observe/discover.js';

export type PsRunner = (args: string[], env: Readonly<Record<string, string>>) => string | Promise<string>;

export interface ProofSource {
  latestEntries(): readonly LatestObservedEntry[];
  hiddenHostedOwners(): ReadonlySet<string>;
  lastScanAt(): number;
  scanRev(): number;
  rescan?: () => Promise<void>;
}

export type ProofFailureCode = 'unproven' | 'hosted' | 'unbound' | 'unmapped';

export type ProofResult =
  | {
      ok: true;
      ref: string;
      nativeId: string;
      kind: string;
      anchor: string;
      scanRev: number;
    }
  | {
      ok: false;
      code: ProofFailureCode;
      message: string;
      retryable: boolean;
    };

export interface ProveOptions {
  ps?: PsRunner;
  uid?: number;
  /**
   * How long each `ps` may take (default 5 s): the executor passes its discovery's, sized from the
   * last good scan, so a proof on a loaded machine waits as long as a scan would (never the event loop:
   * `ps` runs asynchronously).
   */
  timeoutMs?: number;
}

const MAX_ANCESTOR_HOPS = 30;
const PASS1_LINE = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s*$/;
const PASS2_LINE = /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s(.*)$/;

export function psProofEnv(path = process.env.PATH ?? '/usr/bin:/bin'): Record<string, string> {
  return { LC_ALL: 'C', TZ: 'UTC', PATH: path };
}

function defaultRunPs(args: string[], env: Readonly<Record<string, string>>, timeoutMs: number = PS_TIMEOUT.minMs): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'ps',
      args,
      {
        encoding: 'utf8',
        env,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 32 * 1024 * 1024,
      },
      (err, stdout) => {
        if (err) return reject(err);
        resolve(stdout);
      },
    );
  });
}

function fail(code: ProofFailureCode, message: string, retryable = false): ProofResult {
  return { ok: false, code, message, retryable };
}

function parsePass1(output: string): Map<number, { ppid: number; startSec: number }> {
  const map = new Map<number, { ppid: number; startSec: number }>();
  for (const rawLine of output.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    const m = PASS1_LINE.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const startSec = parseUtcStart(m[3]!);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ppid) || ppid < 0 || startSec === undefined) {
      continue;
    }
    map.set(pid, { ppid, startSec });
  }
  return map;
}

function parsePass2(
  output: string,
  chainSet: ReadonlySet<number>,
): { ok: true; rows: Map<number, { startSec: number; command: string }> } | { ok: false; reason: string } {
  const rows = new Map<number, { startSec: number; command: string }>();
  for (const rawLine of output.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    const m = PASS2_LINE.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const startSec = parseUtcStart(m[2]!);
    if (!Number.isSafeInteger(pid) || pid <= 0 || startSec === undefined) continue;
    if (!chainSet.has(pid)) continue;
    if (rows.has(pid)) {
      return { ok: false, reason: `duplicate process row for pid ${pid}` };
    }
    rows.set(pid, { startSec, command: m[3]!.trim() });
  }
  return { ok: true, rows };
}

/**
 * Prove which observed terminal agent spawned a local caller process using two-pass `ps`
 * verification and strict ancestor matching (RF-18).
 */
export async function proveCallerProcess(
  childPid: number,
  nonce: string,
  source: ProofSource,
  opts: ProveOptions = {},
): Promise<ProofResult> {
  if (!Number.isSafeInteger(childPid) || childPid <= 0 || !nonce || /\s/.test(nonce)) {
    return fail('unproven', 'invalid proof child pid or nonce');
  }
  const uid = opts.uid ?? process.getuid?.();
  if (uid === undefined) {
    return fail('unproven', 'process proof is unavailable without a user id');
  }

  const runPs: PsRunner = opts.ps ?? ((args, env) => defaultRunPs(args, env, opts.timeoutMs));
  const env = psProofEnv();

  // Pass 1: numeric-only, UID-filtered snapshot (no free-text column -> immune to argv newline spoofing).
  let pass1Out: string;
  try {
    pass1Out = await runPs(['-U', String(uid), '-o', 'pid=,ppid=,lstart='], env);
  } catch {
    return fail('unproven', 'failed to inspect user process table');
  }
  const pass1 = parsePass1(pass1Out);
  const childRow1 = pass1.get(childPid);
  if (!childRow1 || childRow1.ppid <= 1) {
    return fail('unproven', 'proof child process is not visible or has no valid parent');
  }
  const callerPid = childRow1.ppid;
  if (!pass1.has(callerPid)) {
    return fail('unproven', 'caller process is not visible under this user');
  }

  // Build chain [childPid, callerPid (P), A1, A2, ...] up to MAX_ANCESTOR_HOPS above P.
  const chain: number[] = [childPid, callerPid];
  const seen = new Set<number>(chain);
  let curPid = callerPid;
  for (let i = 0; i < MAX_ANCESTOR_HOPS; i++) {
    const cur = pass1.get(curPid);
    if (!cur || cur.ppid <= 0 || cur.ppid === curPid) break;
    const nextPid = cur.ppid;
    if (seen.has(nextPid)) break;
    if (!pass1.has(nextPid)) break;
    chain.push(nextPid);
    seen.add(nextPid);
    curPid = nextPid;
  }

  // Pass 2: targeted command verification for the chain, verifying exact (pid, startSec) against Pass 1.
  let pass2Out: string;
  try {
    pass2Out = await runPs(['-ww', '-o', 'pid=,lstart=,command=', '-p', chain.join(',')], env);
  } catch {
    return fail('unproven', 'failed to verify proof process chain');
  }
  const parsed2 = parsePass2(pass2Out, seen);
  if (!parsed2.ok) {
    return fail('unproven', parsed2.reason);
  }
  const pass2 = parsed2.rows;
  for (const pid of chain) {
    const r1 = pass1.get(pid);
    const r2 = pass2.get(pid);
    if (!r1 || !r2 || r2.startSec !== r1.startSec) {
      return fail('unproven', `process chain verification failed for pid ${pid}`);
    }
  }

  const childCmd = pass2.get(childPid)!.command;
  if (!childCmd.split(/\s+/).includes(nonce)) {
    return fail('unproven', 'proof child command does not carry challenge nonce');
  }

  // Strict ancestors [A1, A2, ...] of P (never P itself, since P is the caller `aio`).
  const strictAncestors = chain.slice(2);

  const inspectAncestors = ():
    | { outcome: 'hosted' }
    | { outcome: 'unmapped' }
    | { outcome: 'matched'; entry: LatestObservedEntry } => {
    const hiddenHosted = source.hiddenHostedOwners();
    const byOwner = new Map<string, LatestObservedEntry>();
    for (const entry of source.latestEntries()) {
      byOwner.set(entry.owner, entry);
    }
    for (const aPid of strictAncestors) {
      const a1 = pass1.get(aPid)!;
      const a2 = pass2.get(aPid)!;
      const owner = `pid:${aPid}:${a1.startSec}`;
      if (hiddenHosted.has(owner) || isHostedAncestor(a2.command)) {
        return { outcome: 'hosted' };
      }
      const entry = byOwner.get(owner);
      if (entry) {
        return { outcome: 'matched', entry };
      }
    }
    return { outcome: 'unmapped' };
  };

  let walk = inspectAncestors();
  const a1StartSec = strictAncestors.length > 0 ? pass1.get(strictAncestors[0]!)!.startSec : 0;
  const lastAt = source.lastScanAt();
  const scanPredatesA1 = strictAncestors.length > 0 && (lastAt === 0 || (a1StartSec + 1) * 1000 > lastAt);
  const shouldRescan =
    source.rescan !== undefined &&
    strictAncestors.length > 0 &&
    (walk.outcome === 'unmapped' || (walk.outcome === 'matched' && (scanPredatesA1 || (!walk.entry.bound && !walk.entry.blocked))));
  if (shouldRescan) {
    try {
      await source.rescan!();
      walk = inspectAncestors();
    } catch {
      // Keep the last scan's view if rescan failed.
    }
  }

  if (walk.outcome === 'hosted') {
    return fail('hosted', 'this session is hosted by agents-io and is missing AIO_SESSION_PASS', false);
  }
  if (walk.outcome === 'unmapped') {
    return fail('unmapped', 'caller is not running inside an observed terminal agent', false);
  }

  const h = walk.entry;
  if (!h.bound || !h.nativeId) {
    return fail('unbound', h.note ?? 'terminal agent is not yet bound to a conversation id', !h.blocked);
  }

  return {
    ok: true,
    ref: h.ref,
    nativeId: h.nativeId,
    kind: h.kind,
    anchor: h.owner,
    scanRev: source.scanRev(),
  };
}
