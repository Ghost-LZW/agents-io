import { homedir } from 'node:os';
import { EXEC_PAST_LIMITS, type ExecQueryError, type HarnessAdapter, type NativePast, type PastCursor } from '@agents-io/protocol';
import type { ExecutorConfig, Instance } from './config.js';
import { shortenHome } from './query.js';

/*
 * Feature `past` (docs/design/session-placement §4.5 step 2; docs/HOSTS.md §4.23; INVARIANTS PL-10,
 * OV-8): the host's `past.list`, this machine's own earlier harness sessions. Each driven (or
 * pane-only) instance's adapter lists its own (`HarnessAdapter.pastSessions`: the same code the
 * daemon runs for its own machine, metadata and the title line only, each listed file's first and
 * last 64 KiB at most), merged here in the host's order (`lastAt` descending, then `<kind>:<native
 * id>` ascending) so one cursor pages every instance. A native session one of this host's bindings
 * holds is left out: the host lists it as hosted. Nothing is journaled or logged; `cwd` and an
 * error's message leave with this machine's home shortened to `~` (PL-1), every field and the
 * whole answer within `EXEC_PAST_LIMITS` (a page ends early rather than come near a frame's limit).
 */

/** A position in this machine's listing: `id` is `<kind>:<native id>` (`""`: before every session at that `lastAt`). */
export type PastListPos = PastCursor;

/** `past.list`'s value. */
export interface PastListValue {
  sessions: NativePast[];
  next?: PastListPos;
  failed?: { harness: string; message: string }[];
}

const after = (a: PastListPos, b: PastListPos) => a.lastAt < b.lastAt || (a.lastAt === b.lastAt && a.id > b.id);
const no = (code: string, message: string, detail?: Record<string, unknown>): ExecQueryError => ({ code, message, retryable: false, ...(detail ? { detail } : {}) });

/**
 * The position an adapter of `kind` is asked from for this machine's position `p`: its own native
 * id when `p` is one of its kind's; else, at that `lastAt`, all of its kind's come after `p` or none
 * do (their ids all sort after or before it).
 */
export function kindBefore(kind: string, p: PastListPos): PastCursor {
  const prefix = `${kind}:`;
  if (p.id.startsWith(prefix)) return { lastAt: p.lastAt, id: p.id.slice(prefix.length) };
  return { lastAt: p.lastAt, id: prefix > p.id ? '' : '￿' };
}

/** `~` and `~/…` as this machine's home. */
function expandHome(p: string, home = homedir()): string {
  if (p === '~') return home;
  if (p.startsWith('~/')) return `${home}${p.slice(1)}`;
  return p;
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The instances whose adapters list their own sessions: driven and pane-only ones (an observe instance follows live processes, it lists nothing). */
function listing(cfg: ExecutorConfig, kind: string | undefined): Instance[] {
  return [...cfg.instances.values()].filter((i) => i.mode !== 'observe' && (kind === undefined || i.kind === kind));
}

/**
 * `past.list` `{ cwd?, under?, kind?, before?, limit }`. `bound`: the native ids this host's
 * bindings hold (left out). Each instance is asked for `limit` from the cursor; the page is what
 * every instance has said up to the earliest place one of them stopped at (`next`), so a later
 * page asks each from there again and no session is skipped or listed twice.
 */
export async function pastList(
  args: Record<string, unknown>,
  cfg: ExecutorConfig,
  bound: ReadonlySet<string>,
  log: (level: 'debug' | 'info' | 'warn' | 'error' | 'fatal', msg: string, data?: unknown) => void,
): Promise<{ ok: true; value: PastListValue } | { ok: false; error: ExecQueryError }> {
  const limit = args.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > EXEC_PAST_LIMITS.maxLimit) return { ok: false, error: no('invalid_args', `limit is 1 to ${EXEC_PAST_LIMITS.maxLimit}`, { field: 'limit' }) };
  if (args.cwd !== undefined && typeof args.cwd !== 'string') return { ok: false, error: no('invalid_args', 'cwd is a directory', { field: 'cwd' }) };
  if (args.kind !== undefined && typeof args.kind !== 'string') return { ok: false, error: no('invalid_args', 'kind is a harness kind', { field: 'kind' }) };
  const b = args.before as { lastAt?: unknown; id?: unknown } | undefined;
  if (b !== undefined && (b === null || typeof b !== 'object' || typeof b.lastAt !== 'number' || !Number.isFinite(b.lastAt) || typeof b.id !== 'string'))
    return { ok: false, error: no('invalid_args', 'before is { lastAt, id }', { field: 'before' }) };
  const before = b !== undefined ? { lastAt: b.lastAt as number, id: b.id as string } : undefined;
  const cwd = typeof args.cwd === 'string' ? expandHome(args.cwd) : undefined;
  if (cwd !== undefined && !cwd.startsWith('/')) return { ok: false, error: no('cwd_refused', `${args.cwd} is not an absolute directory (or ~/…)`, { reason: 'not_absolute', path: args.cwd }) };
  const under = args.under === true;
  const includeChildren = args.includeChildren === true;

  const failed: { harness: string; message: string }[] = [];
  const all: { pos: PastListPos; n: NativePast }[] = [];
  // The earliest place (in the listing's order) an instance with more stopped at: the page holds what comes before it.
  let frontier: PastListPos | undefined;
  for (const inst of listing(cfg, typeof args.kind === 'string' ? args.kind : undefined)) {
    let a: HarnessAdapter;
    try {
      a = inst.adapter(log);
    } catch (e) {
      failed.push(failure(inst.name, e));
      continue;
    }
    if (typeof a.pastSessions !== 'function') continue;
    let r: Awaited<ReturnType<NonNullable<HarnessAdapter['pastSessions']>>>;
    try {
      r = await a.pastSessions({ ...(cwd !== undefined ? { cwd } : {}), under, ...(before ? { before: kindBefore(inst.kind, before) } : {}), limit, ...(includeChildren ? { includeChildren: true } : {}) });
    } catch (e) {
      failed.push(failure(inst.name, e));
      continue;
    }
    for (const n of r.sessions) all.push({ pos: { lastAt: n.lastAt, id: `${n.kind}:${n.nativeId}` }, n });
    if (r.next) {
      const stop = { lastAt: r.next.lastAt, id: `${inst.kind}:${r.next.id}` };
      if (!frontier || after(frontier, stop)) frontier = stop;
    }
  }
  all.sort((x, y) => (after(x.pos, y.pos) ? 1 : after(y.pos, x.pos) ? -1 : 0));
  const seen = new Set<string>();
  const sessions: NativePast[] = [];
  let full = false;
  // The answer's JSON so far (with room for `next`): a page ends early rather than pass `answerBytes`.
  let bytes = Buffer.byteLength(JSON.stringify({ sessions: [], failed })) + 1024;
  for (const { pos, n } of all) {
    if (before && !after(pos, before)) continue;
    if (frontier && after(pos, frontier)) break;
    // Two instances on one directory list a session once.
    if (seen.has(pos.id)) continue;
    seen.add(pos.id);
    if (bound.has(n.nativeId) || n.nativeId.length > EXEC_PAST_LIMITS.idChars) continue;
    if (!includeChildren && (n.sessionKind === 'subagent' || n.parent !== undefined)) continue;
    const v = view(n);
    const size = Buffer.byteLength(JSON.stringify(v)) + 1;
    if (sessions.length >= limit || (sessions.length > 0 && bytes + size > EXEC_PAST_LIMITS.answerBytes)) {
      full = true;
      break;
    }
    bytes += size;
    sessions.push(v);
  }
  // Full: the next page starts after the last entry given; else after the earliest place an instance stopped at.
  let next: PastListPos | undefined;
  if (full) {
    const l = sessions.at(-1)!;
    next = { lastAt: l.lastAt, id: `${l.kind}:${l.nativeId}` };
  } else if (frontier) next = frontier;
  return { ok: true, value: { sessions, ...(next ? { next } : {}), ...(failed.length ? { failed } : {}) } };
}

/** One session as it leaves the machine: home shortened, title cut to a line's length, a `cwd` too long to take left out. */
function view(n: NativePast): NativePast {
  const cwd = n.cwd !== undefined ? shortenHome(n.cwd) : undefined;
  const transcriptPath = n.transcriptPath !== undefined ? shortenHome(n.transcriptPath) : undefined;
  return {
    nativeId: n.nativeId,
    kind: n.kind,
    ...(cwd !== undefined && cwd.length <= EXEC_PAST_LIMITS.cwdChars ? { cwd } : {}),
    ...(n.title !== undefined ? { title: cut(n.title, EXEC_PAST_LIMITS.titleChars) } : {}),
    ...(n.titleSource !== undefined ? { titleSource: n.titleSource } : {}),
    ...(n.createdAt !== undefined ? { createdAt: n.createdAt } : {}),
    lastAt: n.lastAt,
    ...(n.bytes !== undefined ? { bytes: n.bytes } : {}),
    ...(n.version !== undefined ? { version: cut(n.version, EXEC_PAST_LIMITS.versionChars) } : {}),
    ...(n.model !== undefined ? { model: cut(n.model, EXEC_PAST_LIMITS.modelChars) } : {}),
    ...(n.effort !== undefined ? { effort: cut(n.effort, 64) } : {}),
    ...(n.client !== undefined ? { client: cut(n.client, EXEC_PAST_LIMITS.clientChars) } : {}),
    ...(n.gitBranch !== undefined ? { gitBranch: cut(n.gitBranch, 256) } : {}),
    ...(transcriptPath !== undefined && transcriptPath.length <= EXEC_PAST_LIMITS.cwdChars ? { transcriptPath } : {}),
    ...(n.parent !== undefined && n.parent.length <= EXEC_PAST_LIMITS.idChars ? { parent: n.parent } : {}),
    ...(n.sessionKind === 'subagent' ? { sessionKind: 'subagent' as const } : {}),
    ...(typeof n.runningChildren === 'number' && Number.isInteger(n.runningChildren) && n.runningChildren >= 0 ? { runningChildren: n.runningChildren } : {}),
  };
}

/**
 * Feature `past.info` (SI-3, PL-10, OV-8): `past.info.get` `{ kind, nativeId }`, metadata of one
 * native session on this machine read within the 64 KiB head/tail listing bounds, never stored.
 */
export async function pastInfoGet(
  args: Record<string, unknown>,
  cfg: ExecutorConfig,
  log: (level: 'debug' | 'info' | 'warn' | 'error' | 'fatal', msg: string, data?: unknown) => void,
): Promise<{ ok: true; value: NativePast } | { ok: false; error: ExecQueryError }> {
  const kind = typeof args.kind === 'string' && args.kind ? args.kind : undefined;
  const nativeId = typeof args.nativeId === 'string' && args.nativeId && args.nativeId.length <= EXEC_PAST_LIMITS.idChars ? args.nativeId : undefined;
  if (!kind || !nativeId) return { ok: false, error: no('invalid_args', 'kind and nativeId are required') };
  for (const inst of listing(cfg, kind)) {
    let a: HarnessAdapter;
    try {
      a = inst.adapter(log);
    } catch {
      continue;
    }
    if (typeof a.pastInfo !== 'function') continue;
    try {
      const hit = await a.pastInfo(nativeId);
      if (hit) return { ok: true, value: view(hit) };
    } catch (e) {
      return { ok: false, error: no('failed', cut(shortenMessage(e), EXEC_PAST_LIMITS.messageChars)) };
    }
  }
  return { ok: false, error: no('not_found', `no ${kind} session ${nativeId} on this machine`) };
}

/** An instance that could not list, as the answer says it: its message home-shortened and cut. */
const failure = (harness: string, e: unknown) => ({ harness: cut(harness, 256), message: cut(shortenMessage(e), EXEC_PAST_LIMITS.messageChars) });

/** An error's message with this machine's home shortened (it names files). */
export function shortenMessage(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  const home = homedir();
  return home && home !== '/' ? m.split(home).join('~') : m;
}
