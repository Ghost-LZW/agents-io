import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { sep } from 'node:path';
import { EXEC_QUERY_OPS, type ExecPaneInfo, type ExecQuery, type ExecQueryError, type ExecQueryResult } from '@agents-io/protocol';
import { readPaneDefault, type ExecutorConfig, type Instance, type PaneSettings } from './config.js';
import { resolveCwd } from './open-args.js';
import type { PaneHerdr } from './pane/herdr.js';

/*
 * The host's queries (docs/design/session-placement §2.3, feature `query`): unbound and read only,
 * answered at once from the config and the file system, never journaled. `place.check` runs the
 * checks an `open` would run (the same `resolveCwd`, the same instance lookup) so a host can refuse
 * a create before it writes anything. Its answer gives the directory with this machine's home
 * shortened to `~` (PL-1: no absolute home path leaves the machine), never the realpath under it.
 * With `pane: true` (feature `pane`) it also asks the machine's herdr whether a tab could open.
 */

const no = (code: string, message: string, detail?: Record<string, unknown>): ExecQueryError => ({ code, message, retryable: false, ...(detail ? { detail } : {}) });

/** One query's answer (`qr`). `herdr`: this executor opens panes (feature `pane`). */
export async function answerQuery(q: ExecQuery, cfg: ExecutorConfig, herdr?: PaneHerdr): Promise<ExecQueryResult> {
  if (!(q.op in EXEC_QUERY_OPS)) return { t: 'qr', qid: q.qid, ok: false, error: no('unsupported', `this executor does not answer ${q.op}`) };
  const r = placeCheck(q.args, cfg);
  if (r.ok && q.args.pane === true) {
    const p = await paneCheck(q.args, r.value.kind, cfg, herdr);
    // The directory passed: said with the refusal (`detail.cwd`, home shortened), for a create that runs headless instead.
    if (!p.ok) return { t: 'qr', qid: q.qid, ok: false, error: { ...p.error, detail: { ...p.error.detail, cwd: r.value.cwd } } };
    return { t: 'qr', qid: q.qid, ok: true, value: { ...r.value, pane: p.value } };
  }
  return r.ok ? { t: 'qr', qid: q.qid, ok: true, value: r.value } : { t: 'qr', qid: q.qid, ok: false, error: r.error };
}

/**
 * `place.check` with `pane: true` (feature `pane`, docs/design/session-placement §5.3): could a new
 * herdr tab open here for that kind, on `server` (absent: the configured one, else herdr's
 * default)? `pane_unsupported` (`reason: "kind"`) for a kind that cannot run in a pane here (or
 * `executor_too_old` without pane support), `herdr_unavailable` with herdr's `reason`. Asks herdr
 * `session list` only: nothing is opened.
 */
export async function paneCheck(args: Record<string, unknown>, kind: string | undefined, cfg: ExecutorConfig, herdr: PaneHerdr | undefined): Promise<{ ok: true; value: { state: 'ready'; server: string } } | { ok: false; error: ExecQueryError }> {
  const s = cfg.pane;
  if (!herdr || !s) return { ok: false, error: no('pane_unsupported', 'this executor does not open panes', { reason: 'executor_too_old' }) };
  const k = kind ?? (typeof args.kind === 'string' ? args.kind : undefined);
  if (k !== undefined && !(s.kinds as string[]).includes(k)) return { ok: false, error: no('pane_unsupported', `${k} cannot run in a pane on this machine (pane.kinds: ${s.kinds.join(', ') || 'none'})`, { reason: 'kind', kind: k }) };
  if (s.herdr === 'off') return { ok: false, error: no('herdr_unavailable', 'herdr is off on this machine (observe.herdr: "off")', { reason: 'off' }) };
  const want = typeof args.server === 'string' && args.server !== '' ? args.server : s.server;
  const c = await herdr.check(want);
  if (!c.ok) return { ok: false, error: no('herdr_unavailable', `${c.message} on this machine`, { reason: c.reason, ...(want !== undefined ? { server: want } : {}) }) };
  return { ok: true, value: { state: 'ready', server: c.server.name } };
}

/**
 * What `hello` says of panes here (feature `pane`, `ExecHello.pane`, session-placement §5.3 step
 * 1b): herdr's state and servers now (`session list` only), the kinds that may run in a pane, and
 * `pane.default` as the config file says it now (`aio exec pane default` takes effect at the next
 * connection, without a restart).
 */
export async function paneInfo(s: PaneSettings, herdr: PaneHerdr, configPath?: string): Promise<ExecPaneInfo> {
  const d = (configPath !== undefined ? readPaneDefault(configPath) : undefined) ?? s.default;
  if (s.herdr === 'off') return { state: 'off', default: d, kinds: [...s.kinds] };
  const r = await herdr.servers();
  return { state: r.state, ...(r.state === 'ready' ? { servers: r.servers } : {}), default: d, kinds: [...s.kinds] };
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
  // A pane-only instance (session-placement §5.3) answers only a check that asks for a pane.
  const driven = [...cfg.instances.values()].filter((i) => ((i.mode ?? 'drive') === 'drive' || (i.mode === 'pane' && args.pane === true)) && !i.unavailable);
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
