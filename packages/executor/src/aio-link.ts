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
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { readCurrentSlot, readSlotMeta } from '@agents-io/keeper';
import {
  defaultExecStateDir,
  discoverRunningExecutors,
  formatAmbiguousExecutorsMessage,
  reachSocketPathFor,
  type RunningExecutorRecord,
} from '@agents-io/protocol';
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

export interface KeeperAioLinkResult {
  readonly action: KeeperAioLinkAction;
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

interface InspectedEntry {
  readonly path: string;
  readonly isSymlink: boolean;
  readonly rawTarget?: string;
  readonly target: string | null;
  readonly dangling: boolean;
  readonly kind: Exclude<AioExecutableKind, 'none'>;
  readonly agentsIoLink: boolean;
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

function atomicSymlink(target: string, linkPath: string): void {
  const dir = dirname(linkPath);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const tmp = join(dir, `.aio.link.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
  try {
    symlinkSync(target, tmp);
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
 * Ensure the keeper's `aio` symlink (`$AIO_EXEC_BIN_DIR/aio`, default `~/.local/bin/aio`)
 * points to `<slotsDir>/current/<entry>`, reporting clearly what was found on `PATH` and
 * what action was taken. Never overwrites a regular file or a symlink not made by agents-io.
 */
export function ensureKeeperAioLink(opts: {
  slotsDir: string;
  stateDir: string;
  env?: Readonly<Record<string, string | undefined>>;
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
  const binDirOnPath = (env.PATH ?? '')
    .split(delimiter)
    .some((d) => d.length > 0 && canonicalPath(d) === canonicalPath(binDir));

  const firstOnPath = findFirstAioOnPath(env.PATH);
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
      ...(existing.dangling ? { dangling: true } : {}),
    };

    if (
      existing.isSymlink &&
      existing.rawTarget &&
      resolve(dirname(linkPath), existing.rawTarget) === resolve(target)
    ) {
      const shadow = shadowNote(firstOnPath);
      if (shadow) {
        return {
          action: 'shadowed',
          linkPath,
          target,
          found: foundSummary,
          message: `${linkPath} already points to ${target}${shadow}`,
        };
      }
      return {
        action: 'unchanged',
        linkPath,
        target,
        found: foundSummary,
        message: `${linkPath} already points to ${target}${pathHint}`,
      };
    }

    if (!existing.isSymlink) {
      return {
        action: 'kept_existing',
        linkPath,
        target,
        found: foundSummary,
        message: `found existing file (${existing.kind}) at ${linkPath}; left untouched (refusing to overwrite a file that is not an agents-io link)`,
      };
    }

    if (!existing.agentsIoLink) {
      return {
        action: 'kept_existing',
        linkPath,
        target,
        found: foundSummary,
        message: `found existing non-agents-io link at ${linkPath} (-> ${existing.rawTarget}); left untouched`,
      };
    }

    if (existing.kind === 'daemon') {
      return {
        action: 'kept_existing',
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
        linkPath,
        target,
        found: foundSummary,
        message: `found existing agents-io executor link at ${linkPath} (-> ${existing.target ?? existing.rawTarget}) for another running executor (${otherOwner.stateDir}); left untouched`,
      };
    }

    atomicSymlink(target, linkPath);
    const updatedFirst = findFirstAioOnPath(env.PATH);
    return {
      action: 'updated',
      linkPath,
      target,
      found: foundSummary,
      message: `found existing agents-io executor link at ${linkPath} (-> ${existing.rawTarget}${existing.dangling ? ', dangling' : ''}); updated to ${target}${shadowNote(updatedFirst)}${pathHint}`,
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

  atomicSymlink(target, linkPath);
  return {
    action: 'created',
    linkPath,
    target,
    message: `no aio found on PATH; created ${linkPath} -> ${target}${pathHint}`,
  };
}
