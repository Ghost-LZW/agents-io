import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { sep } from 'node:path';
import { EXEC_QUERY_OPS, type ExecQuery, type ExecQueryError, type ExecQueryResult } from '@agents-io/protocol';
import type { ExecutorConfig, Instance } from './config.js';
import { resolveCwd } from './open-args.js';

/*
 * The host's queries (docs/design/session-placement §2.3, feature `query`): unbound and read only,
 * answered at once from the config and the file system, never journaled. `place.check` runs the
 * checks an `open` would run (the same `resolveCwd`, the same instance lookup) so a host can refuse
 * a create before it writes anything. Its answer gives the directory with this machine's home
 * shortened to `~` (PL-1: no absolute home path leaves the machine), never the realpath under it.
 */

const no = (code: string, message: string, detail?: Record<string, unknown>): ExecQueryError => ({ code, message, retryable: false, ...(detail ? { detail } : {}) });

/** One query's answer (`qr`). */
export function answerQuery(q: ExecQuery, cfg: ExecutorConfig): ExecQueryResult {
  if (!(q.op in EXEC_QUERY_OPS)) return { t: 'qr', qid: q.qid, ok: false, error: no('unsupported', `this executor does not answer ${q.op}`) };
  const r = placeCheck(q.args, cfg);
  return r.ok ? { t: 'qr', qid: q.qid, ok: true, value: r.value } : { t: 'qr', qid: q.qid, ok: false, error: r.error };
}

/**
 * `place.check { cwd?, target?, kind? }`: the directory first (absent: the config's `defaultCwd`),
 * `cwd_refused` with `detail.reason` and the path as sent; then the instance: `target` when named
 * (an instance that drives, of `kind` when both are given), else the first driven instance of
 * `kind` in config order; none: `harness_unknown` with `detail.kinds` (what it drives).
 */
export function placeCheck(args: Record<string, unknown>, cfg: ExecutorConfig): { ok: true; value: { cwd: string; target?: string; kind?: string } } | { ok: false; error: ExecQueryError } {
  const str = (k: string) => (typeof args[k] === 'string' && args[k] !== '' ? (args[k] as string) : undefined);
  const sent = str('cwd');
  const cwd = resolveCwd(sent, cfg);
  if (!cwd.ok) return { ok: false, error: no('cwd_refused', cwd.error.message, { reason: cwd.reason ?? 'outside_roots', path: sent ?? cfg.defaultCwd }) };
  const target = str('target');
  const kind = str('kind');
  const driven = [...cfg.instances.values()].filter((i) => (i.mode ?? 'drive') === 'drive' && !i.unavailable);
  const kinds = [...new Set(driven.map((i) => i.kind))];
  let inst: Instance | undefined;
  if (target !== undefined) {
    inst = driven.find((i) => i.name === target && (kind === undefined || i.kind === kind));
    if (!inst) return { ok: false, error: no('harness_unknown', `no driven harness "${target}"${kind ? ` of kind ${kind}` : ''} in this machine's executor config (it drives ${kinds.join(', ') || 'none'})`, { harness: target, kinds }) };
  } else if (kind !== undefined) {
    inst = driven.find((i) => i.kind === kind);
    if (!inst) return { ok: false, error: no('harness_unknown', `no driven ${kind} harness in this machine's executor config (it drives ${kinds.join(', ') || 'none'})`, { kinds }) };
  }
  return { ok: true, value: { cwd: shortenHome(cwd.value), ...(inst ? { target: inst.name, kind: inst.kind } : {}) } };
}

/** `path` with this machine's home (as given, or its realpath) shortened to `~`. */
export function shortenHome(path: string, home: string = homedir()): string {
  let real = home;
  try {
    real = realpathSync(home);
  } catch {
    // the home as given
  }
  for (const h of new Set([real, home])) {
    if (!h || h === sep) continue;
    const base = h.endsWith(sep) ? h.slice(0, -1) : h;
    if (path === base) return '~';
    if (path.startsWith(base + sep)) return `~${path.slice(base.length)}`;
  }
  return path;
}
