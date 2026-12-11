import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Attention, ContextUsage, Placement, SessionResolvedState } from '@agents-io/protocol';

/*
 * Feature `session.placement` (INVARIANTS PL-1; docs/HOSTS.md §4.19): the helpers the gateway, the
 * CLI and the chat use to say where a session runs. The derivation itself is the gateway's
 * (`Gateway.placement`): it knows the session's run, lane, launch and the index.
 */

/** The name of the daemon's own machine in `Placement.machine` and the `machines` answer. */
export const LOCAL_MACHINE = 'local';

/** `path` with this machine's home shortened to `~` (PL-1: no absolute home path reaches a client). */
export function shortenHome(path: string, home: string = homedir()): string {
  if (!home || home === '/') return path;
  const h = home.endsWith('/') ? home.slice(0, -1) : home;
  if (path === h) return '~';
  if (path.startsWith(`${h}/`)) return `~${path.slice(h.length)}`;
  return path;
}

/** The pane as people read it: `herdr w1:p1` (`<mux> [<server>:]<id>`, the server only when it is not the default one). */
export function paneText(p: NonNullable<Placement['pane']>): string {
  return `${p.mux} ${p.server && p.server !== 'default' ? `${p.server}:` : ''}${p.id}`;
}

/** Human-readable workspace & tab place (`"workspace › tab"`, or whichever label is present; undefined when neither). */
export function tabPlaceText(t: Placement['tab'] | undefined): string | undefined {
  if (!t) return undefined;
  const ws = t.workspaceLabel?.trim();
  const tab = t.label?.trim();
  if (ws && tab) return `${ws} › ${tab}`;
  return ws || tab || undefined;
}

/**
 * The `aio sessions` "where" column: `box-a:~/src/app claude-code fast/high`,
 * `local:~/repo codex (preset deep)`, and for a terminal UI in a herdr pane (feature `session.pane`),
 * whoever started it (decision 68), `box-a:~/src/app claude-code fast · pane herdr w1:p3` while it
 * runs there (`· pane (not running)` when it does not: no pane is said then, PL-1); `· terminal` for
 * one with no pane here can reach (`aio tui`, a terminal outside a multiplexer).
 * Feature `session.running` (SI-7): a headless session no harness process holds now ends with
 * `(not running)`. A session whose state cannot be told (its machine away, `placement.running` left
 * out) says nothing: `away` is the chat's line and `state`'s.
 */
export function placementColumn(p: Placement): string {
  const parts = [`${p.machine}:${p.cwd ?? '?'}`];
  const kind = p.harness?.kind ?? p.harness?.instance;
  if (kind) parts.push(kind);
  const place = tabPlaceText(p.tab);
  if (p.model && p.modelSource === 'preset') parts.push(`(preset ${p.model})${p.effort ? ` ${p.effort}` : ''}`);
  else if (p.model) parts.push(`${p.model}${p.effort ? `/${p.effort}` : ''}`);
  else if (p.effort) parts.push(`effort ${p.effort}`);
  if (p.hosting === 'pane') parts.push(p.pane ? `· pane ${paneText(p.pane)}${place ? ` (${place})` : ''}` : '· pane (not running)');
  else if (p.hosting === 'terminal') parts.push(p.pane ? `· terminal ${paneText(p.pane)}${place ? ` (${place})` : ''}` : `· terminal${p.running === false ? ' (not running)' : ''}`);
  else if (p.running === false) parts.push('(not running)');
  return parts.join(' ');
}

/**
 * The chat `/status` line: `Where: box-a ~/src/app · claude-code (claude) · running claude-x`,
 * `· in herdr w1:p3` for a terminal UI in a herdr pane while it runs there, whoever started it
 * (decision 68; who did is said after it, `(started by agents-io)` or `(started by hand)`, display
 * only), `· in a herdr tab (not running)` when not, `· in a terminal` for one with no pane,
 * `· away` while its machine is. The model chosen and the effort are not repeated (the line above it
 * says them, with a preset as `preset <name>`); what the harness reported running is said, being nowhere else.
 */
export function whereLine(p: Placement): string {
  const parts = [`Where: ${p.machine}${p.cwd ? ` ${p.cwd}` : ''}`];
  if (p.harness) {
    const name = p.harness.target ?? p.harness.instance;
    parts.push(p.harness.kind ? `${p.harness.kind} (${name})` : name);
  }
  if (p.modelId) parts.push(`running ${p.modelId}`);
  const place = tabPlaceText(p.tab);
  const by = p.startedBy === 'host' ? ' (started by agents-io)' : p.startedBy === 'person' ? ' (started by hand)' : '';
  if (p.hosting === 'pane') parts.push(p.pane ? `in ${paneText(p.pane)}${place ? ` (${place})` : ''}${by}` : 'in a herdr tab (not running)');
  else if (p.hosting === 'terminal') parts.push(p.pane ? `in ${paneText(p.pane)}${place ? ` (${place})` : ''}${by}` : `in a terminal${by}`);
  if (p.state === 'away') parts.push('away');
  // Launch material (PL-12): its rev, or why the latest launch went without it.
  if (p.launchMaterial) parts.push(p.launchMaterial.state === 'applied' ? `launch ${p.launchMaterial.rev ?? '(no rev)'}` : `launch skipped (${p.launchMaterial.reason ?? 'unknown'})`);
  return parts.join(' · ');
}

function compactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1).replace(/\.0$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1).replace(/\.0$/, '')}k`;
  return String(n);
}

/** Human-readable context fullness (`42.3k / 200k (21%)` when harness-reported, `42.3k / 200k (21%, learned|model|config)` for secondary sources, else `42.3k tokens`). */
export function formatContextUsage(c: ContextUsage): string {
  if (c.limit !== undefined && c.limit > 0) {
    const pct = Math.round((c.used / c.limit) * 100);
    const src = c.limitSource === 'learned' || c.limitSource === 'model' || c.limitSource === 'config' ? `, ${c.limitSource}` : '';
    return `${compactTokens(c.used)} / ${compactTokens(c.limit)} (${pct}%${src})`;
  }
  return `${compactTokens(c.used)} tokens`;
}

const SAFE_NATIVE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

/** Per-harness CLI command to resume a session when `nativeId` is safe (never option-like) and a resolver knows the kind. */
export function resumeCommandFor(
  kind: string | undefined,
  nativeId: string | undefined,
  resolveCmd?: (kind: string, nativeId: string) => string | undefined,
): string | undefined {
  if (!kind || !nativeId || !SAFE_NATIVE_ID_RE.test(nativeId)) return undefined;
  return resolveCmd?.(kind, nativeId);
}

/** Read at most `maxBytes` from a regular non-symlink file without blocking on FIFOs/special files. */
function readSmallRegularFile(filePath: string, maxBytes = 512): string | undefined {
  let fd: number | undefined;
  try {
    const lst = lstatSync(filePath);
    if (!lst.isFile() || lst.isSymbolicLink() || lst.size > 4096) return undefined;
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(filePath, flags);
    const fst = fstatSync(fd);
    if (!fst.isFile()) return undefined;
    const buf = Buffer.allocUnsafe(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

/**
 * Read the checked-out git branch of a local directory purely from `.git/HEAD` (bounded,
 * non-blocking, symlink-rejecting; supporting verified worktree/submodule `gitdir:` pointers under
 * `.git/worktrees/` or `.git/modules/`, walking up at most 8 parents, never spawning a subprocess).
 */
export function readGitBranchSync(cwd: string | undefined, home: string = homedir()): string | undefined {
  if (!cwd) return undefined;
  let dir = cwd.startsWith('~/') && home ? join(home, cwd.slice(2)) : cwd === '~' && home ? home : cwd;
  if (!isAbsolute(dir)) return undefined;
  for (let depth = 0; depth < 8; depth++) {
    const dotGit = join(dir, '.git');
    let lst;
    try {
      lst = lstatSync(dotGit);
    } catch {
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
      continue;
    }
    if (lst.isSymbolicLink()) return undefined;
    let headPath: string | undefined;
    if (lst.isDirectory()) {
      headPath = join(dotGit, 'HEAD');
    } else if (lst.isFile()) {
      const ptr = readSmallRegularFile(dotGit, 512)?.trim();
      const m = ptr ? /^gitdir:\s*(.+)$/i.exec(ptr) : null;
      if (!m) return undefined;
      const target = m[1]!.trim();
      const gitDir = isAbsolute(target) ? resolve(target) : resolve(dir, target);
      // Only allow standard Git worktree/submodule metadata paths (`/.git/worktrees/...` or `/.git/modules/...`).
      if (!/[\\/]\.git[\\/](worktrees|modules)[\\/]/.test(gitDir)) return undefined;
      headPath = join(gitDir, 'HEAD');
    } else {
      return undefined;
    }
    const head = readSmallRegularFile(headPath, 512)?.trim();
    if (!head) return undefined;
    const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    if (ref) return ref[1]!.trim() || undefined;
    if (/^[0-9a-f]{7,40}$/i.test(head)) return head.slice(0, 7);
    return undefined;
  }
  return undefined;
}

export type ResolvableSessionState = 'idle' | 'running' | 'requires_action' | 'stalled' | 'error' | 'ended';

/**
 * Feature `session.state`: resolve one authoritative `{ phase, reason, confirmedAt }` for a hosted
 * or adopted session from its daemon state, placement, pending requests, attention, and timestamps.
 */
export function resolveSessionState(input: {
  state: ResolvableSessionState | string;
  placement?: Placement;
  pendingRequests: number;
  attention?: Attention;
  endedAt?: number;
  lastAt?: number;
  restoreFailure?: { code: string; reason: string; at: number };
}): SessionResolvedState {
  const attSince = input.attention && input.attention.since > 0 ? input.attention.since : undefined;
  const pickAt = (preferred?: number) => {
    const t = preferred ?? input.lastAt;
    return t !== undefined ? { confirmedAt: t } : {};
  };
  if (input.restoreFailure) {
    return {
      phase: 'failed',
      reason: input.restoreFailure.code,
      detail: input.restoreFailure.reason,
      ...pickAt(input.restoreFailure.at),
    };
  }
  if (input.placement?.state === 'away') return { phase: 'away', reason: 'machine_away', ...pickAt() };
  if (input.state === 'ended') return { phase: 'ended', reason: 'process_exited', ...pickAt(input.endedAt) };
  if (input.pendingRequests > 0 || input.state === 'requires_action') {
    return { phase: 'waiting', reason: 'pending_request', ...pickAt(input.attention?.state === 'needs_you' ? attSince : undefined) };
  }
  if (input.state === 'stalled') {
    return { phase: 'running', reason: 'turn_stalled', ...pickAt(attSince) };
  }
  if (input.state === 'running') {
    return { phase: 'running', reason: 'turn_active', ...pickAt(input.attention?.state === 'working' ? attSince : undefined) };
  }
  // The last turn ended because the harness's side blocked it (`notice.blocked`): the person is the one to act.
  const blocked = input.attention?.state === 'needs_you' ? input.attention.reasons.find((r) => r.kind === 'blocked') : undefined;
  if (blocked) return { phase: 'waiting', reason: 'blocked', ...pickAt(blocked.since > 0 ? blocked.since : attSince) };
  if (input.state === 'error' || input.attention?.state === 'failed') {
    const failedReason = input.attention?.reasons.find((r) => r.kind === 'failed');
    const code = failedReason && 'code' in failedReason && typeof failedReason.code === 'string' && failedReason.code ? failedReason.code : 'turn_failed';
    const failAt = failedReason && 'at' in failedReason && typeof failedReason.at === 'number' && failedReason.at > 0 ? failedReason.at : attSince;
    return { phase: 'failed', reason: code, ...pickAt(failAt) };
  }
  // A terminal UI whose running cannot be told (decision 68: whoever started it).
  if (input.placement !== undefined && input.placement.hosting !== undefined && input.placement.hosting !== 'headless' && input.placement.running === undefined) {
    return { phase: 'unknown', reason: 'unconfirmed', ...pickAt() };
  }
  return { phase: 'idle', reason: input.placement?.running === true ? 'process_idle' : 'no_active_turn', ...pickAt(input.attention?.state === 'idle' ? attSince : undefined) };
}
