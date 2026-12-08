import { accessSync, constants, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import { userInfo } from 'node:os';

/*
 * Resolve a tool on PATH as the user's login shell would (bounded, fail-closed).
 *
 * Background services (launchd on macOS, systemd on Linux) often start `aio-exec` with a minimal
 * service PATH (`/usr/bin:/bin:/usr/sbin:/sbin`) that omits user tool directories like
 * `~/.local/bin` or `/opt/homebrew/bin`. When a bare binary name (such as `herdr`) is not found in
 * `process.env.PATH`, we probe the user's login shell once with a clean minimal seed environment
 * (never forwarding service tokens or proxy settings), capture ONLY `$PATH` over private fd 3
 * (ignoring noisy shell startup output on stdout/stderr), bound both time and byte length, and
 * cache the result briefly.
 */

export const SHELL_PATH_TIMEOUT_MS = 2500;
export const SHELL_PATH_MAX_BYTES = 65_536;
export const SHELL_PATH_CACHE_TTL_MS = 60_000;

export interface ResolveExecutableOptions {
  /** Override current process PATH (tests). */
  envPath?: string;
  /** Override process.env for shell/home lookup (tests). */
  env?: NodeJS.ProcessEnv;
  /** Override platform (tests). */
  platform?: NodeJS.Platform;
  /** Override login-shell PATH reader (tests). */
  readLoginPath?: () => Promise<string | undefined>;
  /** Override probe timeout in ms (tests). */
  timeoutMs?: number;
  /** Override max captured bytes from fd 3 (tests). */
  maxBytes?: number;
  /** Bypass the module-level cache (tests). */
  noCache?: boolean;
}

function isExecutableFile(p: string): boolean {
  try {
    const st = statSync(p);
    if (!st.isFile()) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Search a PATH string for an executable file named `bin`. */
export function findInPath(bin: string, pathEnv: string | undefined): string | undefined {
  if (!bin || !pathEnv) return undefined;
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, bin);
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

/** Single-quote a word safely for POSIX/zsh/bash/fish shells. */
function quoteWord(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}

const COMPATIBLE_LOGIN_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'mksh', 'fish']);

/** Resolve an absolute executable path for a compatible POSIX/login shell. */
export function resolveUserShell(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const candidates: string[] = [];
  if (typeof env.SHELL === 'string' && env.SHELL.trim()) candidates.push(env.SHELL.trim());
  try {
    const info = userInfo();
    if (info.shell) candidates.push(info.shell);
  } catch {
    // userInfo may fail in minimal containers; fall back to standard shells below.
  }
  if (platform === 'darwin') candidates.push('/bin/zsh', '/bin/bash', '/bin/sh');
  else candidates.push('/bin/bash', '/bin/zsh', '/bin/sh');
  for (const c of candidates) {
    if (isAbsolute(c) && COMPATIBLE_LOGIN_SHELLS.has(basename(c)) && isExecutableFile(c)) return c;
  }
  return undefined;
}

/** Minimal clean seed environment for the login-shell probe (never forwards credentials or proxy vars). */
export function cleanShellSeedEnv(shell: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> | undefined {
  let home = typeof env.HOME === 'string' ? env.HOME.trim() : '';
  let user = typeof env.USER === 'string' ? env.USER.trim() : '';
  let logname = typeof env.LOGNAME === 'string' ? env.LOGNAME.trim() : '';
  if (!home || !user || !logname) {
    try {
      const info = userInfo();
      if (!home && info.homedir) home = info.homedir.trim();
      if (!user && info.username) user = info.username.trim();
      if (!logname && info.username) logname = info.username.trim();
    } catch {
      // ignore; fail closed below if home is still missing
    }
  }
  if (!home || !isAbsolute(home)) return undefined;
  const seed: Record<string, string> = {
    SHELL: shell,
    TERM: 'dumb',
    HOME: home,
    PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
  };
  if (user) seed.USER = user;
  if (logname) seed.LOGNAME = logname;
  for (const k of ['TMPDIR', 'ZDOTDIR'] as const) {
    const v = env[k];
    if (typeof v === 'string' && v.length > 0) seed[k] = v;
  }
  return seed;
}

/**
 * Probe the current user's login shell for its `PATH` over private fd 3.
 * Bounded in time and bytes; kills the entire detached process group on timeout or oversize;
 * fails closed (`undefined`) on any error.
 */
export function readLoginShellPathUncached(opts: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  maxBytes?: number;
  shell?: string;
  execPath?: string;
} = {}): Promise<string | undefined> {
  const platform = opts.platform ?? process.platform;
  if (platform === 'win32') return Promise.resolve(undefined);
  const env = opts.env ?? process.env;
  const shell = opts.shell ?? resolveUserShell(env, platform);
  if (!shell) return Promise.resolve(undefined);
  const seedEnv = cleanShellSeedEnv(shell, env);
  if (!seedEnv) return Promise.resolve(undefined);
  const nodeBin = opts.execPath ?? process.execPath;
  if (!nodeBin || !isAbsolute(nodeBin)) return Promise.resolve(undefined);

  const timeoutMs = opts.timeoutMs ?? SHELL_PATH_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? SHELL_PATH_MAX_BYTES;
  const dumpCmd = `exec ${quoteWord(nodeBin)} -e ${quoteWord('process.stdout.write((process.env.PATH||"")+"\\0")')} >&3`;
  const args = ['-l', '-c', dumpCmd];

  return new Promise((resolve) => {
    let settled = false;
    let oversize = false;
    let timedOut = false;
    let totalBytes = 0;
    const chunks: Buffer[] = [];
    let child: ReturnType<typeof spawn> | undefined;
    let timer: NodeJS.Timeout | undefined;

    const killGroup = () => {
      if (!child?.pid) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {}
      }
    };

    const finish = (value: string | undefined) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const fd3 = child?.stdio[3];
      if (fd3 && 'destroy' in fd3 && typeof fd3.destroy === 'function') {
        try {
          fd3.destroy();
        } catch {}
      }
      resolve(value);
    };

    try {
      child = spawn(shell, args, {
        env: seedEnv,
        stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
        detached: true,
      });
    } catch {
      return finish(undefined);
    }

    const fd3 = child.stdio[3];
    if (!fd3 || !('on' in fd3)) {
      killGroup();
      return finish(undefined);
    }

    timer = setTimeout(() => {
      timedOut = true;
      killGroup();
      finish(undefined);
    }, timeoutMs);
    timer.unref?.();

    let sawNul = false;
    let fd3Ended = false;
    let exited = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;

    const maybeDone = () => {
      if (!exited || (!fd3Ended && !sawNul)) return;
      if (oversize || timedOut || exitCode !== 0 || exitSignal !== null) {
        return finish(undefined);
      }
      const raw = Buffer.concat(chunks);
      const nulIdx = raw.indexOf(0);
      const text = (nulIdx >= 0 ? raw.subarray(0, nulIdx) : raw).toString('utf8').trim();
      finish(text.length > 0 ? text : undefined);
    };

    fd3.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        oversize = true;
        killGroup();
        finish(undefined);
        return;
      }
      chunks.push(buf);
      if (buf.includes(0)) {
        sawNul = true;
        maybeDone();
      }
    });

    fd3.on('error', () => {
      killGroup();
      finish(undefined);
    });

    child.on('error', () => {
      killGroup();
      finish(undefined);
    });

    fd3.on('end', () => {
      fd3Ended = true;
      maybeDone();
    });

    child.on('exit', (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      maybeDone();
    });
  });
}

let cachedPath: { value: string | undefined; expiresAt: number } | undefined;
let inFlightProbe: Promise<string | undefined> | undefined;

/** Clear cached login-shell PATH (for tests). */
export function resetLoginShellPathCache(): void {
  cachedPath = undefined;
  inFlightProbe = undefined;
}

/** Read the user's login-shell `PATH` with bounded TTL caching and concurrent-probe coalescing. */
export async function readLoginShellPath(opts: ResolveExecutableOptions = {}): Promise<string | undefined> {
  if (opts.readLoginPath) return opts.readLoginPath();
  if (opts.noCache) {
    return readLoginShellPathUncached({
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.platform ? { platform: opts.platform } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
    });
  }
  const now = Date.now();
  if (cachedPath && now < cachedPath.expiresAt) return cachedPath.value;
  if (inFlightProbe) return inFlightProbe;
  const p = readLoginShellPathUncached({
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.platform ? { platform: opts.platform } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
  })
    .then((value) => {
      if (inFlightProbe === p) {
        cachedPath = { value, expiresAt: Date.now() + SHELL_PATH_CACHE_TTL_MS };
      }
      return value;
    })
    .finally(() => {
      if (inFlightProbe === p) inFlightProbe = undefined;
    });
  inFlightProbe = p;
  return p;
}

/** Merge two PATH strings without duplicate entries, preserving order. */
function mergePathStrings(primary: string | undefined, secondary: string | undefined): string | undefined {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const src of [primary, secondary]) {
    if (!src) continue;
    for (const seg of src.split(delimiter)) {
      if (!seg || seen.has(seg)) continue;
      seen.add(seg);
      parts.push(seg);
    }
  }
  return parts.length > 0 ? parts.join(delimiter) : undefined;
}

export interface ResolvedExecutable {
  path: string;
  /** Merged PATH to pass to the spawned tool when login-shell fallback was used. */
  envPath?: string;
}

/**
 * Resolve a tool name (`bin`) to an executable path and (when found via login-shell fallback)
 * the merged `PATH` so wrapper shims (`#!/usr/bin/env ...`) and child helpers resolve cleanly.
 */
export async function resolveExecutableWithEnv(bin: string, opts: ResolveExecutableOptions = {}): Promise<ResolvedExecutable | undefined> {
  if (!bin) return undefined;
  if (bin.includes('/') || ((opts.platform ?? process.platform) === 'win32' && bin.includes('\\'))) return { path: bin };
  const envPath = opts.envPath !== undefined ? opts.envPath : (opts.env ?? process.env).PATH;
  const direct = findInPath(bin, envPath);
  if (direct) return { path: direct };
  const loginPath = await readLoginShellPath(opts);
  const found = findInPath(bin, loginPath);
  if (!found) return undefined;
  const merged = mergePathStrings(envPath, loginPath);
  return { path: found, ...(merged ? { envPath: merged } : {}) };
}

/**
 * Resolve a tool name (`bin`) to an executable path:
 * 1. Explicit paths containing a separator are returned unchanged.
 * 2. Current `process.env.PATH` is checked first (sync, zero subprocesses).
 * 3. When absent from service `PATH`, falls back to the user's login shell `PATH` (cached, bounded, fail-closed).
 */
export async function resolveExecutable(bin: string, opts: ResolveExecutableOptions = {}): Promise<string | undefined> {
  return (await resolveExecutableWithEnv(bin, opts))?.path;
}
