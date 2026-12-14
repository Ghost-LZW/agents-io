import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { sep } from 'node:path';
import {
  acpInstanceFlavor,
  CONSENT_CODE_PATTERN,
  EXEC_QUERY_OPS,
  formatDrivenHarnesses,
  harnessMatchesInstance,
  workspaceFsFind,
  workspaceFsList,
  workspaceFsRead,
  workspaceGitDiff,
  workspaceGitStatus,
  type CatalogEntry,
  type ExecPaneInfo,
  type ExecQuery,
  type ExecQueryError,
  type ExecQueryResult,
  type GitDiffScope,
  type ModelSourceError,
  type ModelSourceResult,
} from '@agents-io/protocol';
import { readPaneDefault, type ExecutorConfig, type Instance, type PaneSettings } from './config.js';
import { resolveCwd } from './open-args.js';
import { SCREEN_LINES } from './observe/screen.js';
import { paneDriverFor } from './pane/drivers.js';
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

/**
 * Feature `models` (session-placement §2.3): what the queries ask of this machine's resolver. The
 * runtime answers them (it keeps each binding's resolution, for `bid`).
 */
export interface QueryModels {
  /** `models.list`'s value. */
  list(): Promise<Record<string, unknown>>;
  /** The catalog entry of a name (its harness kind decides the target when none is named). */
  entry(name: string): Promise<ModelSourceResult<CatalogEntry>>;
  /** `name` resolved for `inst` as an open would: its display view, and with `bid` whether that binding needs a new process for it. */
  check(name: string, inst: Instance, bid?: string): Promise<ModelSourceResult<{ model: Record<string, unknown>; process?: 'same' | 'differs' }>>;
}

const qerr = (e: ModelSourceError): ExecQueryError => ({ code: e.code, message: e.message, retryable: false, detail: e.detail });

/** Generic async query handler on the executor (returns `{ ok, value | error }`). */
export type QueryHandler = (args: Record<string, unknown>) => Promise<{ ok: true; value: unknown } | { ok: false; error: ExecQueryError }>;

/**
 * Feature `past` (session-placement §4.5 step 2): `past.list`, this machine's own earlier harness
 * sessions (`past.ts` `pastList`, with the native ids this host's bindings hold).
 */
export type QueryPast = QueryHandler;

/** Optional extended query handlers passed to `answerQuery`. */
export interface ExtraQueryHandlers {
  itemDiff?: QueryHandler;
  diffFile?: QueryHandler;
  /** Feature `item.full`: one item's part, whole (`session.item.full`). */
  itemFull?: QueryHandler;
  /** Feature `item.full`: the items a subagent item's run produced (`session.item.children`). */
  itemChildren?: QueryHandler;
  /** Feature `observe.choose`: a person's choice of conversation for an unbound terminal agent (`{ ref, nativeId }`). */
  observeChoose?: QueryHandler;
}

/** One query's answer (`qr`). `herdr`: this executor opens panes (feature `pane`); `models`: its resolver (feature `models`); `past`: it lists its sessions (feature `past`); `pastInfo`: one session's metadata (`past.info.get`). */
export async function answerQuery(
  q: ExecQuery,
  cfg: ExecutorConfig,
  herdr?: PaneHerdr,
  models?: QueryModels,
  past?: QueryPast,
  pastInfo?: QueryPast,
  extra?: ExtraQueryHandlers,
): Promise<ExecQueryResult> {
  if (
    !(q.op in EXEC_QUERY_OPS) ||
    (q.op === 'models.list' && !models) ||
    (q.op === 'past.list' && !past) ||
    (q.op === 'past.info.get' && !pastInfo) ||
    (q.op === 'pane.screen.check' && !herdr) ||
    (q.op === 'session.item.diff' && !extra?.itemDiff) ||
    (q.op === 'session.diff.file' && !extra?.diffFile) ||
    (q.op === 'session.item.full' && !extra?.itemFull) ||
    (q.op === 'session.item.children' && !extra?.itemChildren) ||
    (q.op === 'observe.choose' && !extra?.observeChoose)
  )
    return { t: 'qr', qid: q.qid, ok: false, error: no('unsupported', `this executor does not answer ${q.op}`) };
  if (q.op === 'session.item.diff') {
    const r = await extra!.itemDiff!(q.args);
    return r.ok ? { t: 'qr', qid: q.qid, ok: true, value: r.value } : { t: 'qr', qid: q.qid, ok: false, error: r.error };
  }
  if (q.op === 'session.item.children') {
    const r = await extra!.itemChildren!(q.args);
    return r.ok ? { t: 'qr', qid: q.qid, ok: true, value: r.value } : { t: 'qr', qid: q.qid, ok: false, error: r.error };
  }
  if (q.op === 'session.item.full') {
    const r = await extra!.itemFull!(q.args);
    return r.ok ? { t: 'qr', qid: q.qid, ok: true, value: r.value } : { t: 'qr', qid: q.qid, ok: false, error: r.error };
  }
  if (q.op === 'observe.choose') {
    const r = await extra!.observeChoose!(q.args);
    return r.ok ? { t: 'qr', qid: q.qid, ok: true, value: r.value } : { t: 'qr', qid: q.qid, ok: false, error: r.error };
  }
  if (q.op === 'session.diff.file') {
    const r = await extra!.diffFile!(q.args);
    return r.ok ? { t: 'qr', qid: q.qid, ok: true, value: r.value } : { t: 'qr', qid: q.qid, ok: false, error: r.error };
  }
  if (
    q.op === 'workspace.git.status' ||
    q.op === 'workspace.git.diff' ||
    q.op === 'workspace.fs.list' ||
    q.op === 'workspace.fs.read' ||
    q.op === 'workspace.fs.find'
  ) {
    const r = await workspaceQuery(q.op, q.args, cfg);
    return r.ok ? { t: 'qr', qid: q.qid, ok: true, value: r.value } : { t: 'qr', qid: q.qid, ok: false, error: r.error };
  }
  if (q.op === 'pane.screen.check') {
    const r = await paneScreenCheck(q.args, cfg, herdr!);
    return r.ok ? { t: 'qr', qid: q.qid, ok: true, value: r.value } : { t: 'qr', qid: q.qid, ok: false, error: r.error };
  }
  if (q.op === 'models.list') return { t: 'qr', qid: q.qid, ok: true, value: await models!.list() };
  if (q.op === 'past.list') {
    const r = await past!(q.args);
    return r.ok ? { t: 'qr', qid: q.qid, ok: true, value: r.value } : { t: 'qr', qid: q.qid, ok: false, error: r.error };
  }
  if (q.op === 'past.info.get') {
    const r = await pastInfo!(q.args);
    return r.ok ? { t: 'qr', qid: q.qid, ok: true, value: r.value } : { t: 'qr', qid: q.qid, ok: false, error: r.error };
  }
  const name = typeof q.args.namedModel === 'string' && q.args.namedModel !== '' ? q.args.namedModel : undefined;
  if (name !== undefined && !models) return { t: 'qr', qid: q.qid, ok: false, error: no('unsupported', 'this executor does not resolve model names') };
  let args = q.args;
  // A catalog name without a target or a kind: its kind (the list's `harness`) chooses the target, after the directory.
  if (name !== undefined && typeof args.target !== 'string' && typeof args.kind !== 'string') {
    const cwdOnly = placeCheck({ ...(typeof args.cwd === 'string' ? { cwd: args.cwd } : {}) }, cfg);
    if (!cwdOnly.ok) return { t: 'qr', qid: q.qid, ok: false, error: cwdOnly.error };
    const e = await models!.entry(name);
    if (!e.ok) return { t: 'qr', qid: q.qid, ok: false, error: qerr(e.error) };
    args = { ...args, kind: e.value.harness };
  }
  const r = placeCheck(args, cfg);
  if (!r.ok) return { t: 'qr', qid: q.qid, ok: false, error: r.error };
  let value: Record<string, unknown> = r.value;
  if (name !== undefined) {
    const inst = r.value.target !== undefined ? cfg.instances.get(r.value.target) : undefined;
    if (!inst) return { t: 'qr', qid: q.qid, ok: false, error: no('harness_unknown', 'no driven instance here for that name', { kinds: [] }) };
    const bid = typeof args.bid === 'string' ? args.bid : undefined;
    const m = await models!.check(name, inst, bid);
    if (!m.ok) return { t: 'qr', qid: q.qid, ok: false, error: qerr(m.error) };
    value = { ...value, ...m.value };
  }
  if (args.pane === true) {
    const p = await paneCheck(args, r.value.kind, cfg, herdr, r.value.target);
    // The directory passed: said with the refusal (`detail.cwd`, home shortened), for a create that runs headless instead.
    if (!p.ok) return { t: 'qr', qid: q.qid, ok: false, error: { ...p.error, detail: { ...p.error.detail, cwd: r.value.cwd } } };
    value = { ...value, pane: p.value };
  }
  return { t: 'qr', qid: q.qid, ok: true, value };
}

/**
 * Feature `listen.line` (INVARIANTS OV-4, RF-17): read-only check whether a single-use consent
 * challenge token (`CONSENT_CODE_PATTERN`) was echoed inside `pane`. Returns ONLY `{ matched }`;
 * raw screen text never leaves the executor (OV-8, OV-10).
 */
export async function paneScreenCheck(
  args: Record<string, unknown>,
  cfg: ExecutorConfig,
  herdr: PaneHerdr,
): Promise<{ ok: true; value: { matched: boolean } } | { ok: false; error: ExecQueryError }> {
  const pane = typeof args.pane === 'string' && args.pane.trim() ? args.pane.trim() : undefined;
  const token = typeof args.token === 'string' ? args.token : undefined;
  if (!pane) return { ok: false, error: no('invalid_args', 'pane id is required', { field: 'pane' }) };
  if (!token || !CONSENT_CODE_PATTERN.test(token)) return { ok: false, error: no('invalid_args', 'token must be a valid consent challenge code', { field: 'token' }) };
  const want = typeof args.server === 'string' && args.server !== '' ? args.server : cfg.pane?.server;
  const c = await herdr.check(want);
  if (!c.ok) return { ok: false, error: no('herdr_unavailable', `${c.message} on this machine`, { reason: c.reason, ...(want !== undefined ? { server: want } : {}) }) };
  const raw = await herdr.read(c.server, pane, SCREEN_LINES);
  if (raw === undefined) return { ok: true, value: { matched: false } };
  // eslint-disable-next-line no-control-regex
  const plain = raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g, '');
  return { ok: true, value: { matched: plain.includes(token) } };
}

/**
 * `place.check` with `pane: true` (feature `pane`, docs/design/session-placement §5.3): could a new
 * herdr tab open here for that kind, on `server` (absent: the configured one, else herdr's
 * default)? `pane_unsupported` (`reason: "kind"`) for a kind that cannot run in a pane here (or
 * `executor_too_old` without pane support), `herdr_unavailable` with herdr's `reason`. Asks herdr
 * `session list` only: nothing is opened.
 */
export async function paneCheck(
  args: Record<string, unknown>,
  kind: string | undefined,
  cfg: ExecutorConfig,
  herdr: PaneHerdr | undefined,
  target?: string,
): Promise<{ ok: true; value: { state: 'ready'; server: string } } | { ok: false; error: ExecQueryError }> {
  const s = cfg.pane;
  if (!herdr || !s) return { ok: false, error: no('pane_unsupported', 'this executor does not open panes', { reason: 'executor_too_old' }) };
  const k = kind ?? (typeof args.kind === 'string' ? args.kind : undefined);
  if (k !== undefined) {
    const driver = paneDriverFor(k);
    if (!driver || !(s.kinds as string[]).includes(k)) {
      return { ok: false, error: no('pane_unsupported', `${k} cannot run in a pane on this machine (pane.kinds: ${s.kinds.join(', ') || 'none'})`, { reason: 'kind', kind: k }) };
    }
    const instName = target ?? (typeof args.target === 'string' ? args.target : undefined);
    const inst = instName !== undefined ? cfg.instances.get(instName) : undefined;
    if (inst) {
      const sup = driver.supports(inst);
      if (!sup.ok) return { ok: false, error: no('pane_unsupported', sup.reason, { reason: 'kind', kind: k }) };
    }
  }
  if (s.herdr === 'off') return { ok: false, error: no('herdr_unavailable', 'herdr is off on this machine (observe.herdr: "off")', { reason: 'off' }) };
  const want = typeof args.server === 'string' && args.server !== '' ? args.server : s.server;
  const c = await herdr.check(want);
  if (!c.ok) return { ok: false, error: no('herdr_unavailable', `${c.message} on this machine`, { reason: c.reason, ...(want !== undefined ? { server: want } : {}) }) };
  const hasWs = await herdr.hasWorkspace(c.server);
  if (hasWs === false) return { ok: false, error: no('herdr_unavailable', 'herdr has no workspace on this machine', { reason: 'no_workspace', server: c.server.name }) };
  return { ok: true, value: { state: 'ready', server: c.server.name } };
}

/**
 * What `hello` says of panes here (feature `pane`, `ExecHello.pane`, session-placement §5.3 step
 * 1b): herdr's state and servers now (`session list` + read-only `workspace list`), the kinds that
 * may run in a pane, and `pane.default` as the config file says it now (`aio exec pane default`
 * takes effect at the next connection, without a restart).
 */
export async function paneInfo(s: PaneSettings, herdr: PaneHerdr, configPath?: string): Promise<ExecPaneInfo> {
  const d = (configPath !== undefined ? readPaneDefault(configPath) : undefined) ?? s.default;
  if (s.herdr === 'off') return { state: 'off', default: d, kinds: [...s.kinds] };
  const r = await herdr.servers(s.server);
  return { state: r.state, ...('servers' in r ? { servers: r.servers } : {}), default: d, kinds: [...s.kinds] };
}

/**
 * `place.check { cwd?, target?, kind? }`: the directory first (absent: the config's `defaultCwd`),
 * `cwd_refused` with `detail.reason` and the path as sent; then the instance: `target` when named
 * (an instance that drives, matching `kind` by kind or explicit ACP flavor when both are given),
 * else the first driven instance of `kind` (exact kind first, then explicit ACP flavor) in config
 * order; none: `harness_unknown` with `detail.kinds` (and `detail.flavors` when present).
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
  const { kinds, flavors, summary } = formatDrivenHarnesses(driven);
  const detailBase = { kinds, ...(flavors.length ? { flavors } : {}) };
  let inst: Instance | undefined;
  if (target !== undefined) {
    inst = driven.find((i) => i.name === target && (kind === undefined || harnessMatchesInstance(kind, i)));
    if (!inst) return { ok: false, error: no('harness_unknown', `no driven harness "${target}"${kind ? ` of kind ${kind}` : ''} in this machine's executor config (it drives ${summary})`, { harness: target, ...detailBase }) };
  } else if (kind !== undefined) {
    inst = driven.find((i) => i.kind === kind) ?? driven.find((i) => acpInstanceFlavor(i) === kind);
    if (!inst) return { ok: false, error: no('harness_unknown', `no driven ${kind} harness in this machine's executor config (it drives ${summary})`, detailBase) };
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

/**
 * Feature `workspace` (INVARIANTS SI-10): read-only git status/diff and workspace browsing on this
 * executor's disk. Validates `cwd` and every `extraDir` against `cfg.cwdRoots` and denies secrets
 * across the executor link (`allowSecrets: false`).
 */
async function workspaceQuery(
  op: 'workspace.git.status' | 'workspace.git.diff' | 'workspace.fs.list' | 'workspace.fs.read' | 'workspace.fs.find',
  args: Record<string, unknown>,
  cfg: ExecutorConfig,
): Promise<{ ok: true; value: unknown } | { ok: false; error: ExecQueryError }> {
  const rawCwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined;
  if (!rawCwd) return { ok: false, error: no('invalid_args', 'cwd is required') };
  const checkedCwd = resolveCwd(rawCwd, cfg);
  if (!checkedCwd.ok) return { ok: false, error: checkedCwd.error };
  const cwd = checkedCwd.value;

  const extraDirs: string[] = [];
  if (Array.isArray(args.extraDirs)) {
    for (const d of args.extraDirs) {
      if (typeof d !== 'string' || !d.trim()) continue;
      const checked = resolveCwd(d.trim(), cfg);
      if (checked.ok) extraDirs.push(checked.value);
    }
  }
  const changedPaths = new Set<string>(
    Array.isArray(args.changedPaths) ? args.changedPaths.filter((p): p is string => typeof p === 'string' && p.length > 0) : [],
  );
  // Secrets never cross the executor link by default (SI-10).
  const allowSecrets = false;

  if (op === 'workspace.git.status') {
    const r = await workspaceGitStatus({
      cwd,
      ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      ...(typeof args.cursor === 'string' ? { cursor: args.cursor } : {}),
      changedPaths,
    });
    return r.ok ? { ok: true, value: r.value } : { ok: false, error: no(r.code, r.message) };
  }
  if (op === 'workspace.git.diff') {
    const path = typeof args.path === 'string' && args.path ? args.path : undefined;
    if (!path) return { ok: false, error: no('invalid_args', 'path is required') };
    const scope: GitDiffScope = args.scope === 'staged' || args.scope === 'unstaged' ? args.scope : 'head';
    const r = await workspaceGitDiff({
      cwd,
      path,
      scope,
      ...(typeof args.cursor === 'string' ? { cursor: args.cursor } : {}),
      ...(typeof args.maxLines === 'number' ? { maxLines: args.maxLines } : {}),
      ...(typeof args.maxBytes === 'number' ? { maxBytes: args.maxBytes } : {}),
      allowSecrets,
    });
    return r.ok ? { ok: true, value: r.value } : { ok: false, error: no(r.code, r.message) };
  }
  if (op === 'workspace.fs.list') {
    const r = await workspaceFsList({
      cwd,
      extraDirs,
      ...(typeof args.path === 'string' ? { path: args.path } : {}),
      ...(typeof args.includeIgnored === 'boolean' ? { includeIgnored: args.includeIgnored } : {}),
      ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      ...(typeof args.cursor === 'string' ? { cursor: args.cursor } : {}),
      changedPaths,
    });
    return r.ok ? { ok: true, value: r.value } : { ok: false, error: no(r.code, r.message) };
  }
  if (op === 'workspace.fs.read') {
    const path = typeof args.path === 'string' && args.path ? args.path : undefined;
    if (!path) return { ok: false, error: no('invalid_args', 'path is required') };
    const r = await workspaceFsRead({
      ...(args.outside === true ? { outsideRoots: cfg.cwdRoots } : {}),
      ...(typeof args.assetOf === 'string' ? { assetOf: args.assetOf } : {}),
      cwd,
      extraDirs,
      path,
      ...(typeof args.startLine === 'number' ? { startLine: args.startLine } : {}),
      ...(typeof args.maxLines === 'number' ? { maxLines: args.maxLines } : {}),
      ...(typeof args.maxBytes === 'number' ? { maxBytes: args.maxBytes } : {}),
      ...(args.as === 'bytes' ? { as: 'bytes' as const } : {}),
      ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
      allowSecrets,
    });
    if (!r.ok) return { ok: false, error: no(r.code, r.message) };
    // Preserve the requested spelling so the host can match it without guessing this machine's home.
    return { ok: true, value: args.outside === true ? { ...r.value, path } : r.value };
  }
  const r = await workspaceFsFind({
    cwd,
    extraDirs,
    ...(typeof args.query === 'string' ? { query: args.query } : {}),
    ...(typeof args.glob === 'string' ? { glob: args.glob } : {}),
    ...(typeof args.path === 'string' ? { path: args.path } : {}),
    ...(typeof args.maxDepth === 'number' ? { maxDepth: args.maxDepth } : {}),
    ...(typeof args.includeIgnored === 'boolean' ? { includeIgnored: args.includeIgnored } : {}),
    ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
    ...(typeof args.cursor === 'string' ? { cursor: args.cursor } : {}),
    changedPaths,
  });
  return r.ok ? { ok: true, value: r.value } : { ok: false, error: no(r.code, r.message) };
}
