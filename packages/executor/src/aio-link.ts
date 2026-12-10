import { randomBytes } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { buildEntryInvocation, readCurrentSlot, readSlotMeta } from '@agents-io/keeper';
import {
  defaultExecStateDir,
  discoverRunningExecutors,
  formatAmbiguousExecutorsMessage,
  reachSocketPathFor,
  type RunningExecutorRecord,
} from '@agents-io/protocol/lite';
import { expandHome } from './paths.js';

export type AioExecutableKind = 'executor' | 'daemon' | 'other' | 'none';

export interface AioOnPathStatus {
  readonly path: string | null;
  readonly target: string | null;
  readonly kind: AioExecutableKind;
  readonly reachesExecutor: boolean;
  readonly reason?: string;
}

export type KeeperAioLinkAction = 'created' | 'updated' | 'unchanged' | 'kept_existing' | 'shadowed';

/**
 * How `aio` reaches the current slot: a `symlink` to its entry (run by `#!/usr/bin/env node`), or a
 * `launcher` script that runs the entry on the executor's own runtime, for a machine whose agents
 * have no `node` on PATH (a symbolic link would fail there with `env: node: not found`).
 */
export type KeeperAioLinkForm = 'symlink' | 'launcher';

export interface KeeperAioLinkResult {
  readonly action: KeeperAioLinkAction;
  /** The form wanted at `linkPath` (what is there after `created` / `updated` / `unchanged` / `shadowed`). */
  readonly form: KeeperAioLinkForm;
  readonly linkPath: string;
  readonly target: string;
  readonly found?: {
    readonly path: string;
    readonly target: string | null;
    readonly kind: AioExecutableKind;
    readonly isSymlink: boolean;
    readonly dangling?: boolean;
  };
  readonly message: string;
}

/** The environment variable a launcher passes its own path in (`$0`): `main.ts` reads it as the name it was started by. */
export const AIO_LAUNCHED_AS_ENV = 'AIO_LAUNCHED_AS';

/** The second line of every launcher agents-io writes: how one is told from a file somebody else put there. */
const LAUNCHER_MARK = '# agents-io executor launcher:';

const shQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * The launcher for `target` run as `command ...prefixArgs`: a POSIX shell script that names itself to
 * the program (`AIO_LAUNCHED_AS`, so it answers as `aio`) and carries the target on its mark line.
 */
export function aioLauncherScript(target: string, command: string, prefixArgs: readonly string[]): string {
  return [
    '#!/bin/sh',
    `${LAUNCHER_MARK} ${target}`,
    '# Written by the executor at its start, on its own runtime; it rewrites this file, edit nothing here.',
    `${AIO_LAUNCHED_AS_ENV}="$0" exec ${[command, ...prefixArgs].map(shQuote).join(' ')} "$@"`,
    '',
  ].join('\n');
}

/** The target named on a launcher's mark line, when `filePath` is a launcher agents-io wrote. */
function launcherTarget(filePath: string): string | undefined {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size > 8192) return undefined;
    const lines = readFileSync(filePath, 'utf8').split('\n');
    if (lines[0] !== '#!/bin/sh' || !lines[1]?.startsWith(`${LAUNCHER_MARK} `)) return undefined;
    return lines[1].slice(LAUNCHER_MARK.length + 1) || undefined;
  } catch {
    return undefined;
  }
}

interface InspectedEntry {
  readonly path: string;
  readonly isSymlink: boolean;
  readonly rawTarget?: string;
  readonly target: string | null;
  readonly dangling: boolean;
  readonly kind: Exclude<AioExecutableKind, 'none'>;
  /** agents-io made it: a symbolic link into an executor or daemon checkout, or a launcher (`launcher`). */
  readonly agentsIoLink: boolean;
  readonly launcher?: boolean;
}

function canonicalPath(p: string): string {
  const abs = resolve(p);
  const trailing: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const real = realpathSync(cur);
      return trailing.length > 0 ? join(real, ...trailing.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      trailing.push(basename(cur));
      cur = parent;
    }
  }
}

function isInsideDir(parent: string, child: string): boolean {
  const p = canonicalPath(parent);
  const c = canonicalPath(child);
  return c === p || c.startsWith(`${p}/`) || c.startsWith(`${p}\\`);
}

function toPosix(p: string): string {
  return p.split('\\').join('/');
}

function classifyByPathAndPackage(filePath: string): 'executor' | 'daemon' | undefined {
  const norm = toPosix(filePath);
  if (/(?:^|\/)packages\/executor\/(?:dist\/main\.js|src\/main\.ts)$/.test(norm)) return 'executor';
  if (/(?:^|\/)packages\/daemon\/(?:dist\/cli\.js|src\/cli\.ts)$/.test(norm)) return 'daemon';
  if (/(?:^|\/)bin\/aio-exec$/.test(norm)) return 'executor';

  let cur = dirname(filePath);
  for (let i = 0; i < 4; i++) {
    const pjPath = join(cur, 'package.json');
    try {
      if (statSync(pjPath).isFile()) {
        const parsed = JSON.parse(readFileSync(pjPath, 'utf8')) as { name?: unknown };
        if (parsed.name === '@agents-io/executor') return 'executor';
        if (parsed.name === '@agents-io/daemon') return 'daemon';
        break;
      }
    } catch {
      // Continue walking up.
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return undefined;
}

function classifyRegularFileContents(filePath: string): 'executor' | 'daemon' | undefined {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0 || st.size > 4096) return undefined;
    const text = readFileSync(filePath, 'utf8');
    if (text.includes('@agents-io/daemon') || text.includes('packages/daemon/dist/cli.js')) return 'daemon';
    if (text.includes('@agents-io/executor') || text.includes('packages/executor/dist/main.js')) return 'executor';
  } catch {
    // Ignore unreadable files.
  }
  return undefined;
}

function inspectEntry(entryPath: string): InspectedEntry | undefined {
  let lst;
  try {
    lst = lstatSync(entryPath);
  } catch {
    return undefined;
  }
  const isSymlink = lst.isSymbolicLink();
  const rawTarget = isSymlink ? readlinkSync(entryPath) : undefined;
  let resolvedTarget: string | null = null;
  let dangling = false;
  if (isSymlink) {
    try {
      resolvedTarget = realpathSync(entryPath);
    } catch {
      dangling = true;
      resolvedTarget = rawTarget ? resolve(dirname(entryPath), rawTarget) : null;
    }
  } else {
    resolvedTarget = canonicalPath(entryPath);
  }

  const byPath = resolvedTarget ? classifyByPathAndPackage(resolvedTarget) : undefined;
  if (isSymlink) {
    if (byPath === 'executor' || byPath === 'daemon') {
      return {
        path: entryPath,
        isSymlink: true,
        rawTarget,
        target: resolvedTarget,
        dangling,
        kind: byPath,
        agentsIoLink: true,
      };
    }
    return {
      path: entryPath,
      isSymlink: true,
      rawTarget,
      target: resolvedTarget,
      dangling,
      kind: 'other',
      agentsIoLink: false,
    };
  }

  const launched = launcherTarget(entryPath);
  if (launched !== undefined) {
    return {
      path: entryPath,
      isSymlink: false,
      target: launched,
      dangling: !existsSync(launched),
      kind: 'executor',
      agentsIoLink: true,
      launcher: true,
    };
  }
  const kind = byPath ?? classifyRegularFileContents(entryPath) ?? 'other';
  return {
    path: entryPath,
    isSymlink: false,
    target: resolvedTarget,
    dangling: false,
    kind,
    agentsIoLink: false,
  };
}

function findFirstAioOnPath(pathEnv: string | undefined): InspectedEntry | undefined {
  for (const dir of (pathEnv ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, 'aio');
    try {
      const st = statSync(candidate);
      if (!st.isFile()) continue;
      accessSync(candidate, fsConstants.X_OK);
    } catch {
      continue;
    }
    const inspected = inspectEntry(candidate);
    if (inspected) return inspected;
  }
  return undefined;
}

function sameFile(a: string, b: string): boolean {
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    return sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    return false;
  }
}

/**
 * Inspect whichever `aio` comes first on `PATH` and report whether invoking it (with `env`)
 * reaches this executor's reach socket.
 */
export function inspectAioOnPath(opts: {
  stateDir: string;
  env?: Readonly<Record<string, string | undefined>>;
}): AioOnPathStatus {
  const env = opts.env ?? process.env;
  const found = findFirstAioOnPath(env.PATH);
  if (!found) {
    return {
      path: null,
      target: null,
      kind: 'none',
      reachesExecutor: false,
      reason: 'no aio found on PATH',
    };
  }

  const expectedSockRaw = reachSocketPathFor(opts.stateDir);
  const expectedSock = canonicalPath(expectedSockRaw);
  const sockActive = existsSync(expectedSockRaw);

  if (found.kind === 'other') {
    return {
      path: found.path,
      target: found.target,
      kind: 'other',
      reachesExecutor: false,
      reason: 'aio on PATH is not an agents-io CLI',
    };
  }

  const envSocket = env.AIO_SOCKET?.trim();
  if (envSocket) {
    if (canonicalPath(envSocket) !== expectedSock) {
      return {
        path: found.path,
        target: found.target,
        kind: found.kind,
        reachesExecutor: false,
        reason: `AIO_SOCKET points to ${resolve(envSocket)}, not ${expectedSockRaw}`,
      };
    }
    return sockActive
      ? { path: found.path, target: found.target, kind: found.kind, reachesExecutor: true }
      : {
          path: found.path,
          target: found.target,
          kind: found.kind,
          reachesExecutor: false,
          reason: `executor reach socket ${expectedSockRaw} is not active`,
        };
  }

  if (found.kind === 'daemon') {
    return {
      path: found.path,
      target: found.target,
      kind: 'daemon',
      reachesExecutor: false,
      reason: 'aio on PATH points to a daemon CLI, not this executor',
    };
  }

  const envState = env.AIO_EXEC_STATE?.trim();
  if (envState) {
    const fromEnvSock = canonicalPath(reachSocketPathFor(envState));
    if (fromEnvSock !== expectedSock) {
      return {
        path: found.path,
        target: found.target,
        kind: 'executor',
        reachesExecutor: false,
        reason: `AIO_EXEC_STATE points to ${resolve(envState)}, not ${resolve(opts.stateDir)}`,
      };
    }
    return sockActive
      ? { path: found.path, target: found.target, kind: 'executor', reachesExecutor: true }
      : {
          path: found.path,
          target: found.target,
          kind: 'executor',
          reachesExecutor: false,
          reason: `executor reach socket ${expectedSockRaw} is not active`,
        };
  }

  const discovered = discoverRunningExecutors(env);
  if (discovered.kind === 'ambiguous') {
    return {
      path: found.path,
      target: found.target,
      kind: 'executor',
      reachesExecutor: false,
      reason: formatAmbiguousExecutorsMessage(discovered.entries),
    };
  }

  const targetSockRaw =
    discovered.kind === 'single'
      ? discovered.entry.reachSocket
      : reachSocketPathFor(defaultExecStateDir(env));
  if (canonicalPath(targetSockRaw) !== expectedSock) {
    return {
      path: found.path,
      target: found.target,
      kind: 'executor',
      reachesExecutor: false,
      reason: `aio resolves to ${targetSockRaw}, not this executor's ${expectedSockRaw}`,
    };
  }
  if (!sockActive) {
    return {
      path: found.path,
      target: found.target,
      kind: 'executor',
      reachesExecutor: false,
      reason: `executor reach socket ${expectedSockRaw} is not active`,
    };
  }
  return {
    path: found.path,
    target: found.target,
    kind: 'executor',
    reachesExecutor: true,
  };
}

/** Put a symbolic link to `target`, or a launcher file holding `launcher`, at `linkPath` in one rename. */
function atomicPlace(linkPath: string, want: { target: string; launcher?: string }): void {
  const dir = dirname(linkPath);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const tmp = join(dir, `.aio.link.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
  try {
    if (want.launcher !== undefined) {
      writeFileSync(tmp, want.launcher, { mode: 0o755, flag: 'wx' });
      chmodSync(tmp, 0o755);
    } else {
      symlinkSync(want.target, tmp);
    }
    renameSync(tmp, linkPath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Best-effort cleanup.
    }
    throw err;
  }
}

function findNodeOnPath(pathEnv: string | undefined): boolean {
  for (const dir of (pathEnv ?? '').split(delimiter)) {
    if (!dir) continue;
    try {
      const candidate = join(dir, 'node');
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, fsConstants.X_OK);
      return true;
    } catch {
      // Not here.
    }
  }
  return false;
}

/** Join PATH strings in order, each directory once. */
function mergePaths(paths: readonly (string | undefined)[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    for (const d of (p ?? '').split(delimiter)) {
      if (!d || seen.has(d)) continue;
      seen.add(d);
      out.push(d);
    }
  }
  return out.join(delimiter);
}

function belongsToOtherLiveExecutor(
  targetPath: string | null,
  ownStateDir: string,
  env: Readonly<Record<string, string | undefined>>,
): RunningExecutorRecord | undefined {
  if (!targetPath) return undefined;
  const ownKey = canonicalPath(ownStateDir);
  const discovered = discoverRunningExecutors(env);
  const entries =
    discovered.kind === 'single'
      ? [discovered.entry]
      : discovered.kind === 'ambiguous'
        ? discovered.entries
        : [];
  for (const e of entries) {
    if (canonicalPath(e.stateDir) === ownKey) continue;
    if (e.slotsDir && isInsideDir(e.slotsDir, targetPath)) return e;
  }
  return undefined;
}

/**
 * Ensure the keeper's `aio` (`$AIO_EXEC_BIN_DIR/aio`, default `~/.local/bin/aio`) runs
 * `<slotsDir>/current/<entry>`, reporting clearly what was found on `PATH` and what action was taken.
 * A symbolic link where every PATH the agents run with (`paths`, default `env.PATH`) has `node`, or
 * the entry needs no runtime; else a launcher script on this process's own runtime (`aioLauncherScript`).
 * Never overwrites a regular file or a symlink not made by agents-io, nor another live executor's,
 * and never puts one ahead of an `aio` already on one of those PATHs.
 */
export function ensureKeeperAioLink(opts: {
  slotsDir: string;
  stateDir: string;
  env?: Readonly<Record<string, string | undefined>>;
  /** The PATHs the agents here run with (the service's and the login shell's); default `[env.PATH]`. */
  paths?: readonly (string | undefined)[];
  /** The runtime that runs a script entry (default this process's, `process.execPath`). */
  runtime?: string;
}): KeeperAioLinkResult {
  const env = opts.env ?? process.env;
  const resolvedSlotsDir = resolve(opts.slotsDir);
  const currentSlot = readCurrentSlot(resolvedSlotsDir);
  const entryRel = (currentSlot ? readSlotMeta(resolvedSlotsDir, currentSlot)?.entry : undefined) ?? 'packages/executor/dist/main.js';
  const target = join(resolvedSlotsDir, 'current', entryRel);

  try {
    const realEntry = realpathSync(target);
    chmodSync(realEntry, 0o755);
  } catch {
    // Best-effort executable bit on the slot entry.
  }

  const paths = opts.paths ?? [env.PATH];
  const searchPath = mergePaths(paths);
  const invocation = buildEntryInvocation(join(resolvedSlotsDir, 'current'), entryRel);
  const needsRuntime = invocation.prefixArgs.length > 0;
  const runtime = opts.runtime ?? process.execPath;
  const form: KeeperAioLinkForm = needsRuntime && !paths.every((p) => findNodeOnPath(p)) ? 'launcher' : 'symlink';
  const launcher = form === 'launcher' ? aioLauncherScript(target, runtime, [target]) : undefined;
  const want = { target, ...(launcher !== undefined ? { launcher } : {}) };
  const formNote = form === 'launcher' ? ` (a launcher on ${runtime}: no node on the agents' PATH)` : '';

  const home = env.HOME?.trim() || homedir();
  const binDirRaw = env.AIO_EXEC_BIN_DIR?.trim() || join(home, '.local', 'bin');
  const binDir = resolve(
    binDirRaw === '~'
      ? home
      : binDirRaw.startsWith('~/')
        ? join(home, binDirRaw.slice(2))
        : expandHome(binDirRaw),
  );
  const linkPath = join(binDir, 'aio');
  const binDirOnPath = searchPath
    .split(delimiter)
    .some((d) => d.length > 0 && canonicalPath(d) === canonicalPath(binDir));

  const firstOnPath = findFirstAioOnPath(searchPath);
  const existing = inspectEntry(linkPath);

  const shadowNote = (p: InspectedEntry | undefined): string => {
    if (!p) return '';
    if (canonicalPath(p.path) === canonicalPath(linkPath) || sameFile(p.path, linkPath)) return '';
    const arrow = p.target && p.target !== p.path ? ` -> ${p.target}` : '';
    return `; note: ${p.path} (${p.kind}${arrow}) appears earlier on PATH and shadows ${linkPath}`;
  };
  const pathHint = binDirOnPath ? '' : ` (note: ${binDir} is not on PATH)`;

  if (existing) {
    const foundSummary = {
      path: existing.path,
      target: existing.target,
      kind: existing.kind,
      isSymlink: existing.isSymlink,
      ...(existing.launcher ? { launcher: true } : {}),
      ...(existing.dangling ? { dangling: true } : {}),
    };

    const isWanted =
      launcher !== undefined
        ? existing.launcher === true && readFileSafe(linkPath) === launcher
        : existing.isSymlink && existing.rawTarget !== undefined && resolve(dirname(linkPath), existing.rawTarget) === resolve(target);
    if (isWanted) {
      const shadow = shadowNote(firstOnPath);
      if (shadow) {
        return {
          action: 'shadowed',
          form,
          linkPath,
          target,
          found: foundSummary,
          message: `${linkPath} already runs ${target}${formNote}${shadow}`,
        };
      }
      return {
        action: 'unchanged',
        form,
        linkPath,
        target,
        found: foundSummary,
        message: `${linkPath} already runs ${target}${formNote}${pathHint}`,
      };
    }

    if (!existing.isSymlink && !existing.launcher) {
      return {
        action: 'kept_existing',
        form,
        linkPath,
        target,
        found: foundSummary,
        message: `found existing file (${existing.kind}) at ${linkPath}; left untouched (refusing to overwrite a file that is not an agents-io link)`,
      };
    }

    if (!existing.agentsIoLink) {
      return {
        action: 'kept_existing',
        form,
        linkPath,
        target,
        found: foundSummary,
        message: `found existing non-agents-io link at ${linkPath} (-> ${existing.rawTarget}); left untouched`,
      };
    }

    if (existing.kind === 'daemon') {
      return {
        action: 'kept_existing',
        form,
        linkPath,
        target,
        found: foundSummary,
        message: `found existing agents-io daemon link at ${linkPath} (-> ${existing.target ?? existing.rawTarget}); left untouched (remove ${linkPath} if this machine runs only an executor)`,
      };
    }

    const otherOwner = belongsToOtherLiveExecutor(existing.target, opts.stateDir, env);
    if (otherOwner) {
      return {
        action: 'kept_existing',
        form,
        linkPath,
        target,
        found: foundSummary,
        message: `found existing agents-io executor link at ${linkPath} (-> ${existing.target ?? existing.rawTarget}) for another running executor (${otherOwner.stateDir}); left untouched`,
      };
    }

    atomicPlace(linkPath, want);
    const updatedFirst = findFirstAioOnPath(searchPath);
    const was = existing.launcher ? `launcher for ${existing.target}` : `${existing.rawTarget}`;
    return {
      action: 'updated',
      form,
      linkPath,
      target,
      found: foundSummary,
      message: `found existing agents-io executor link at ${linkPath} (-> ${was}${existing.dangling ? ', dangling' : ''}); updated to ${target}${formNote}${shadowNote(updatedFirst)}${pathHint}`,
    };
  }

  if (firstOnPath) {
    const arrow = firstOnPath.target && firstOnPath.target !== firstOnPath.path ? ` (-> ${firstOnPath.target})` : '';
    const extra =
      firstOnPath.kind === 'daemon'
        ? ' (remove it if this machine runs only an executor)'
        : '';
    return {
      action: 'kept_existing',
      form,
      linkPath,
      target,
      found: {
        path: firstOnPath.path,
        target: firstOnPath.target,
        kind: firstOnPath.kind,
        isSymlink: firstOnPath.isSymlink,
      },
      message: `found existing ${firstOnPath.kind} aio on PATH at ${firstOnPath.path}${arrow}; left untouched and did not create ${linkPath}${extra}`,
    };
  }

  atomicPlace(linkPath, want);
  return {
    action: 'created',
    form,
    linkPath,
    target,
    message: `no aio found on PATH; created ${linkPath} -> ${target}${formNote}${pathHint}`,
  };
}

function readFileSafe(p: string): string | undefined {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return undefined;
  }
}
