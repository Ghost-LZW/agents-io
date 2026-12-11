import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname as osHostname, platform } from 'node:os';
import { dirname, join as pathJoin } from 'node:path';
import {
  check,
  describeTlsError,
  ensurePrivateDir,
  EXEC_JOIN,
  ExecJoinGranted,
  ExecJoinPending,
  ExecJoinRefused,
  parseExecInviteLink,
  readPrivateFile,
  writePrivateFile,
  type ExecJoinRequest,
} from '@agents-io/protocol';
import type { ExecLog } from './bindings.js';
import { discoverHarnesses, readConfigFile, starterConfig, type ExecutorConfigFile } from './config.js';
import { randomNonce, sha256hex } from './ids.js';
import { dialHashPath, hostDir, joinsDir, readExecutorVersion, tokenPath } from './paths.js';

/*
 * `aio-exec join <link>` (docs/design/host-executor §4.1): post to the invite link and long-poll
 * until the owner approves, then keep the machine token. The `joinNonce` is stored under the
 * code's hash first, so running `join` again with the same link continues the same join; the token
 * is written (0600) before the nonce is deleted, so a token on disk always wins and an executor
 * that has one never polls again. Then the starter config: this host, every harness installed
 * here, `/` as the root and the home directory as the default cwd, so a fresh machine works with
 * no edits. Nobody types or compares anything.
 */

export class JoinError extends Error {
  override name = 'JoinError';
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface JoinOptions {
  stateDir: string;
  configPath: string;
  log: ExecLog;
  /** PATH the harnesses are looked up on (default this process's). */
  path?: string;
  hostname?: string;
  /** Tests: shorter waits. */
  pollTimeoutMs?: number;
  retryMs?: { min: number; max: number };
  signal?: AbortSignal;
}

export interface Joined {
  hostId: string;
  machineId: string;
  /** It had joined with this link before: nothing was asked. */
  already: boolean;
}

/** The join record under the code's hash: the nonce while pending; which host it joined (and where it dials) after. */
type JoinRecord = { joinNonce: string } | { hostId: string; machineId: string; wsUrl?: string };

const REFUSAL_TEXT: Record<string, string> = {
  unknown_code: 'the host does not know this invite link; ask for a new one',
  code_used: 'this invite link is already used by another machine; ask for a new one',
  expired: 'this invite link has expired; ask for a new one (`aio executor invite <name>` on the host)',
  rejected: 'the owner turned this machine away; if that was a mistake, run the same command again and ask the owner to approve it',
};

export async function join(link: string, o: JoinOptions): Promise<Joined> {
  const parsed = parseExecInviteLink(link);
  if (!parsed) throw new JoinError('bad_link', 'not an invite link (expected http(s)://<host>/executor/join/aioi_…)');
  ensurePrivateDir(o.stateDir, 'state directory');
  ensurePrivateDir(joinsDir(o.stateDir), 'joins directory');
  const recPath = pathJoin(joinsDir(o.stateDir), sha256hex(parsed.code));
  const rec = existsSync(recPath) ? (JSON.parse(readPrivateFile(recPath)) as JoinRecord) : undefined;
  if (rec && 'hostId' in rec && existsSync(tokenPath(o.stateDir, rec.hostId))) {
    // The config may have been removed, or another one named: put this host back in it.
    if (rec.wsUrl !== undefined && !hasHost(o.configPath, rec.hostId)) {
      writeConfig(o.configPath, rec.hostId, rec.wsUrl, discoverHarnesses(o.path ?? process.env.PATH));
      o.log('info', `added host ${rec.hostId} to ${o.configPath}`);
    }
    o.log('info', `already joined host ${rec.hostId} as machine ${rec.machineId}`);
    return { hostId: rec.hostId, machineId: rec.machineId, already: true };
  }
  const joinNonce = rec && 'joinNonce' in rec ? rec.joinNonce : randomNonce();
  if (!rec || !('joinNonce' in rec)) writePrivateFile(recPath, JSON.stringify({ joinNonce } satisfies JoinRecord));

  const harnesses = discoverHarnesses(o.path ?? process.env.PATH);
  const body: ExecJoinRequest = {
    joinNonce,
    hostname: (o.hostname ?? osHostname()).slice(0, 255),
    os: platform(),
    exec: { version: readExecutorVersion() },
    harnesses: Object.keys(harnesses),
  };
  let granted: ExecJoinGranted;
  try {
    granted = await poll(parsed.joinUrl, body, o);
  } catch (e) {
    // Turned away: the next run is a new join (a new nonce), which the owner can approve.
    if (e instanceof JoinError && e.code === 'rejected') rmSync(recPath, { force: true });
    throw e;
  }

  // The token first; only then is the nonce dropped (§4.1 step 4).
  ensurePrivateDir(hostDir(o.stateDir, granted.hostId), 'host directory');
  writePrivateFile(tokenPath(o.stateDir, granted.hostId), granted.token);
  writePrivateFile(dialHashPath(o.stateDir, granted.hostId), sha256hex(granted.dialToken));
  writePrivateFile(recPath, JSON.stringify({ hostId: granted.hostId, machineId: granted.machineId, wsUrl: granted.wsUrl } satisfies JoinRecord));
  writeConfig(o.configPath, granted.hostId, granted.wsUrl, harnesses);
  o.log('info', `joined host ${granted.hostId} as machine ${granted.machineId}`);
  return { hostId: granted.hostId, machineId: granted.machineId, already: false };
}

/** Post, and post again while the answer is `202` (each one a long poll), until the tokens or a refusal. */
async function poll(url: string, body: ExecJoinRequest, o: JoinOptions): Promise<ExecJoinGranted> {
  const retry = o.retryMs ?? { min: 1000, max: 30_000 };
  let wait = retry.min;
  let toldPending = false;
  for (;;) {
    if (o.signal?.aborted) throw new JoinError('aborted', 'join stopped');
    let res: Response;
    const sent = Date.now();
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.any([AbortSignal.timeout(o.pollTimeoutMs ?? EXEC_JOIN.pollMs + 15_000), ...(o.signal ? [o.signal] : [])]),
      });
    } catch (err) {
      if (o.signal?.aborted) throw new JoinError('aborted', 'join stopped');
      const tlsErr = describeTlsError(err, new URL(url).host);
      if (tlsErr?.isTlsVerify) {
        throw new JoinError('tls_verify_failed', tlsErr.message);
      }
      if (tlsErr?.isTls) {
        throw new JoinError('tls_handshake_failed', tlsErr.message);
      }
      const cause = (err as { cause?: { code?: unknown; message?: unknown } } | null)?.cause;
      const why = typeof cause?.code === 'string' ? cause.code : typeof cause?.message === 'string' ? cause.message : err instanceof Error ? err.message : String(err);
      o.log('warn', `cannot reach the host at ${new URL(url).host} (${why}); trying again. If that address is wrong, the host's owner sets executors.publicUrl and makes a new link`);
      await new Promise((r) => setTimeout(r, wait));
      wait = Math.min(retry.max, wait * 2);
      continue;
    }
    wait = retry.min;
    const answer: unknown = await res.json().catch(() => undefined);
    if (res.status === 202 && check(ExecJoinPending, answer)) {
      if (!toldPending) o.log('info', `waiting for the owner to approve this machine; on the host: aio executor approve ${answer.name ?? '<name>'}`);
      toldPending = true;
      // The host holds each poll open; one that answers at once is not asked again at once.
      if (Date.now() - sent < retry.min) await new Promise((r) => setTimeout(r, retry.min));
      continue;
    }
    if (res.status === 200 && check(ExecJoinGranted, answer)) return answer;
    // A server error (or a proxy's 502/504) passes: ask again.
    if (res.status >= 500) {
      o.log('warn', `the host answered ${res.status}; trying again`);
      await new Promise((r) => setTimeout(r, retry.min));
      continue;
    }
    if (check(ExecJoinRefused, answer)) throw new JoinError(answer.error.code, REFUSAL_TEXT[answer.error.code] ?? answer.error.message);
    throw new JoinError('bad_answer', `the host answered ${res.status} with something that is not a join answer`);
  }
}

function hasHost(path: string, hostId: string): boolean {
  try {
    return existsSync(path) && readConfigFile(path).hosts[hostId] !== undefined;
  } catch {
    return false;
  }
}

/** Add the host to an existing config, or write the starter config. */
function writeConfig(path: string, hostId: string, url: string, harnesses: Record<string, { use: string }>): void {
  let cfg: ExecutorConfigFile;
  if (existsSync(path)) {
    cfg = readConfigFile(path);
    // One that holds only this machine's model resolver (`aio exec models set` before any join): the starter config with it.
    if (!Object.keys(cfg.hosts).length && !Object.keys(cfg.harnesses).length) cfg = { ...cfg, ...starterConfig(hostId, url, harnesses) };
    else cfg.hosts[hostId] = { url };
  } else {
    cfg = starterConfig(hostId, url, harnesses);
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
}

/** The machine token for a host, as `join` stored it. */
export function readToken(stateDir: string, hostId: string): string {
  return readPrivateFile(tokenPath(stateDir, hostId)).trim();
}
