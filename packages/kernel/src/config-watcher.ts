import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readlinkSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { findEnvFile } from './config.js';
import type { LogFn } from './gateway.js';

/*
 * Watches a daemon's config file and its env file for on-disk changes (`console.liveChannels`).
 *
 * Handles all writer kinds:
 * - In-place editor writes (modify events on the file in its parent directory).
 * - Atomic temp-file + rename writes (rename events on the parent directory).
 * - Kubernetes ConfigMap / Secret directory mounts without `subPath` (where `<file> -> ..data/<file>`
 *   and `..data -> ..YYYY_MM_DD_...` is atomically swapped via `rename("..data_tmp", "..data")`):
 *   watches the directory containing `..data` rather than pinning the ephemeral timestamped target
 *   directory, so swaps are detected indefinitely across updates.
 * - Multi-hop symlinks (up to 16 hops) and symlinked parent directories.
 *
 * Events are filtered to relevant filenames, debounced, and deduplicated by a SHA-256 fingerprint
 * of the config file bytes + active env file bytes so rapid bursts, non-atomic write pairs, or
 * console `PUT /api/config` writes (which call `syncFingerprint()`) do not trigger redundant applies.
 */

const MAX_SYMLINK_HOPS = 16;
const DEFAULT_DEBOUNCE_MS = 200;
const DEFAULT_FALLBACK_POLL_MS = 2_000;

export interface ConfigFileWatcherOptions {
  /** Path to the config file being followed. */
  configPath: string;
  /** Explicit env file path (if configured via `--env-file`); otherwise resolved via `findEnvFile`. */
  envFile?: string;
  /** Tenant configs only read `.env.live` next to the config file (`findEnvFile({ pinned: true })`). */
  pinnedEnv?: boolean;
  /** Debounce window in ms (default 200). */
  debounceMs?: number;
  /** Fallback polling interval in ms used only if `fs.watch` fails (default 2000). */
  fallbackPollMs?: number;
  /** Called once per settled change whose content fingerprint differs from the last observed one. */
  onChange: () => void;
  log?: LogFn;
}

function hashFileBytes(path: string): string {
  try {
    const buf = readFileSync(path);
    return 'sha256:' + createHash('sha256').update(buf).digest('hex');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return 'missing';
    return `err:${code ?? (err as Error).message}`;
  }
}

/**
 * Collect `(directory -> Set<relevantFilename>)` entries to watch for `targetPath`, following
 * symlinks without descending into a directory symlink's ephemeral target (such as Kubernetes
 * ConfigMap `..data -> ..2026_...`).
 */
function collectWatchTargets(targetPath: string, targets: Map<string, Set<string>>): void {
  const add = (dir: string, name: string) => {
    const resolvedDir = resolve(dir);
    let set = targets.get(resolvedDir);
    if (!set) {
      set = new Set<string>();
      targets.set(resolvedDir, set);
    }
    set.add(name);
    set.add('..data');
  };

  let cur = resolve(targetPath);
  const seen = new Set<string>();

  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop++) {
    if (seen.has(cur)) break;
    seen.add(cur);

    const dir = dirname(cur);
    const base = basename(cur);
    add(dir, base);

    // If the parent directory itself is a symlink (e.g. a swapped config dir), watch its parent too.
    try {
      const dirSt = lstatSync(dir);
      if (dirSt.isSymbolicLink()) {
        const parentOfDir = dirname(dir);
        if (parentOfDir !== dir) add(parentOfDir, basename(dir));
        // Stop descending into a symlinked directory's ephemeral target.
        break;
      }
    } catch {
      // Directory may not exist yet; nothing more to follow.
      break;
    }

    let st;
    try {
      st = lstatSync(cur);
    } catch {
      break;
    }
    if (!st.isSymbolicLink()) break;

    let rawLink: string;
    try {
      rawLink = readlinkSync(cur);
    } catch {
      break;
    }

    // Check whether an intermediate segment of the relative/absolute link target is a directory
    // symlink (like `..data` in `..data/aio.config.json`). If so, watching its parent directory
    // for that symlink name catches atomic directory swaps without pinning the timestamped target.
    const nextPath = resolve(dir, rawLink);
    const nextDir = dirname(nextPath);
    if (nextDir !== dir) {
      try {
        const nextDirSt = lstatSync(nextDir);
        if (nextDirSt.isSymbolicLink()) {
          add(dirname(nextDir), basename(nextDir));
          break;
        }
      } catch {
        // Watch the parent of `nextDir` if `nextDir` is e.g. `..data` not yet present.
        const parent = dirname(nextDir);
        if (parent !== nextDir && existsSync(parent)) {
          add(parent, basename(nextDir));
        }
        break;
      }
    }

    cur = nextPath;
  }
}

export class ConfigFileWatcher {
  private readonly configPath: string;
  private readonly envFile?: string;
  private readonly pinnedEnv: boolean;
  private readonly debounceMs: number;
  private readonly fallbackPollMs: number;
  private readonly onChange: () => void;
  private readonly log?: LogFn;

  private readonly watchers: FSWatcher[] = [];
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private lastFingerprint: string;
  private closed = false;

  constructor(opts: ConfigFileWatcherOptions) {
    this.configPath = resolve(opts.configPath);
    this.envFile = opts.envFile ? resolve(opts.envFile) : undefined;
    this.pinnedEnv = opts.pinnedEnv === true;
    this.debounceMs = Math.max(0, opts.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.fallbackPollMs = Math.max(100, opts.fallbackPollMs ?? DEFAULT_FALLBACK_POLL_MS);
    this.onChange = opts.onChange;
    this.log = opts.log;
    this.lastFingerprint = this.computeFingerprint();
  }

  /** Begin watching the config file and its env file. */
  start(): void {
    if (this.closed || this.watchers.length > 0 || this.pollTimer) return;
    const targets = new Map<string, Set<string>>();
    collectWatchTargets(this.configPath, targets);

    const envCandidates = new Set<string>();
    if (this.envFile) {
      envCandidates.add(this.envFile);
    } else {
      // Always watch `.env.live` next to the config file even if it does not exist yet.
      envCandidates.add(join(dirname(this.configPath), '.env.live'));
      const found = this.safeFindEnvFile();
      if (found) envCandidates.add(found);
    }
    for (const envPath of envCandidates) {
      collectWatchTargets(envPath, targets);
    }

    let needFallbackPoll = false;
    for (const [dir, names] of targets) {
      if (!existsSync(dir)) {
        needFallbackPoll = true;
        continue;
      }
      try {
        const w = watch(dir, { persistent: false }, (_eventType, filename) => {
          if (this.closed) return;
          if (filename !== null && filename !== undefined) {
            const name = String(filename);
            if (!names.has(name) && name !== '..data' && !name.startsWith('..data')) {
              return;
            }
          }
          this.scheduleCheck();
        });
        w.on('error', (err) => {
          if (this.closed) return;
          this.log?.('warn', `config watcher on ${dir} error (${err.message}); falling back to polling`);
          try {
            w.close();
          } catch {
            // ignore close error
          }
          this.ensureFallbackPoll();
        });
        this.watchers.push(w);
      } catch (err) {
        this.log?.('warn', `config watcher failed on ${dir} (${(err as Error).message}); falling back to polling`);
        needFallbackPoll = true;
      }
    }

    if (needFallbackPoll) {
      this.ensureFallbackPoll();
    }
  }

  /**
   * Synchronize the stored fingerprint with what is currently on disk.
   * Called by `Gateway.applyChannelsNow()` so a console `PUT /api/config` write does not
   * trigger a duplicate watcher apply once its debounced fs event arrives.
   */
  syncFingerprint(): void {
    this.lastFingerprint = this.computeFingerprint();
  }

  /** Stop all directory watchers and cancel pending timers. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    for (const w of this.watchers.splice(0)) {
      try {
        w.close();
      } catch {
        // ignore close error
      }
    }
  }

  private safeFindEnvFile(): string | undefined {
    try {
      return findEnvFile({ configDir: dirname(this.configPath), ...(this.pinnedEnv ? { pinned: true } : {}) });
    } catch {
      return undefined;
    }
  }

  private computeFingerprint(): string {
    const cfgHash = hashFileBytes(this.configPath);
    let envPath: string | undefined;
    let envHash: string;
    if (this.envFile) {
      envPath = this.envFile;
      envHash = hashFileBytes(envPath);
    } else {
      try {
        envPath = findEnvFile({ configDir: dirname(this.configPath), ...(this.pinnedEnv ? { pinned: true } : {}) });
        envHash = envPath ? hashFileBytes(envPath) : 'none';
      } catch (err) {
        envPath = join(dirname(this.configPath), '.env.live');
        envHash = `err:${(err as Error).message}`;
      }
    }
    return `${cfgHash}\0${envPath ?? ''}\0${envHash}`;
  }

  private scheduleCheck(): void {
    if (this.closed) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      this.checkNow();
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }

  private ensureFallbackPoll(): void {
    if (this.closed || this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      this.checkNow();
    }, this.fallbackPollMs);
    this.pollTimer.unref?.();
  }

  private checkNow(): void {
    if (this.closed) return;
    const fp = this.computeFingerprint();
    if (fp === this.lastFingerprint) return;
    this.lastFingerprint = fp;
    this.onChange();
  }
}
