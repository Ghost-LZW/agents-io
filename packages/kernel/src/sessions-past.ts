import { homedir } from 'node:os';
import type { PastCursor, PastSession } from '@agents-io/protocol';

/*
 * Earlier sessions (feature `sessions.past`, docs/design/session-placement §4.2; docs/HOSTS.md
 * §4.23): the listing's order, its cursor, and the merge of its sources. The sessions this daemon
 * hosted (the session index) and the harnesses' own sessions on this machine (their adapters'
 * `pastSessions`) are each listed newest first in one order: `lastAt` descending, then an id
 * ascending (`h:<session key>` for a hosted one, `n:<kind>:<native id>` for a native one). A page is
 * a merge of the sources in that order; its cursor (`next`, the next page's `before`) is the
 * position of its last entry, the same for every source, so no source is asked for what an earlier
 * page listed.
 */

export const PAST_LIMIT_DEFAULT = 30;
export const PAST_LIMIT_MAX = 100;

/** A position in the listing. */
export interface PastPos {
  lastAt: number;
  id: string;
}

export const hostedPastId = (sessionKey: string): string => `h:${sessionKey}`;
export const nativePastId = (kind: string, nativeId: string): string => `n:${kind}:${nativeId}`;

/** `a` comes after `b` in the listing. */
export const pastAfter = (a: PastPos, b: PastPos): boolean => a.lastAt < b.lastAt || (a.lastAt === b.lastAt && a.id > b.id);

/** The opaque cursor: `c_` and base64url of the position. */
export function encodePastCursor(p: PastPos): string {
  return `c_${Buffer.from(JSON.stringify({ t: p.lastAt, i: p.id })).toString('base64url')}`;
}

/** A cursor this daemon gave, else undefined. */
export function decodePastCursor(s: string): PastPos | undefined {
  if (!s.startsWith('c_')) return undefined;
  try {
    const v = JSON.parse(Buffer.from(s.slice(2), 'base64url').toString('utf8')) as { t?: unknown; i?: unknown };
    if (typeof v.t !== 'number' || !Number.isFinite(v.t) || typeof v.i !== 'string' || !/^[hn]:/.test(v.i)) return undefined;
    return { lastAt: v.t, id: v.i };
  } catch {
    return undefined;
  }
}

/**
 * The position a harness adapter of `kind` is asked from (`PastQuery.before`), for the listing's
 * cursor `c`: its own native id when the cursor is one of its kind's; else, at the same `lastAt`,
 * all of its kind's sessions come after the cursor or none do (their ids all sort after or before it).
 */
export function nativeBefore(kind: string, c: PastPos | undefined): PastCursor | undefined {
  if (!c) return undefined;
  const prefix = `n:${kind}:`;
  if (c.id.startsWith(prefix)) return { lastAt: c.lastAt, id: c.id.slice(prefix.length) };
  return { lastAt: c.lastAt, id: prefix > c.id ? '' : '￿' };
}

/** One entry of a source, with its position. */
export interface PastItem {
  pos: PastPos;
  entry: PastSession;
}

/**
 * A source of the listing: `fill` gives its next entries in order (at least `want` asked for),
 * `done` when it has no more. A fill may give nothing and not be done (everything it looked at was
 * filtered out); it must then have moved on, so the next fill looks further.
 */
export interface PastSource {
  fill(want: number): Promise<{ items: PastItem[]; done: boolean }>;
}

/** Fills in a row that give nothing, past which a source that is not done counts as failed (a guard: the sources here always move on). */
export const PAST_EMPTY_FILLS_MAX = 10_000;

/**
 * Another machine's source (step 2, its executor's `past.list`) in one `sessions.past` call: asked
 * at most `asks` times, and not again once `ms` has passed since the call began (each ask waits at
 * most the executor link's query deadline); past either it fails (`partial` `failed`), so a slow or
 * broken executor cannot hold a page for long.
 */
export const PAST_REMOTE_BUDGET = { asks: 16, ms: 15_000 } as const;

/**
 * One page: the sources merged in the listing's order, at most `limit`. `more`: a source may have
 * more (the page's last position is then the next page's cursor). A source is done only when it
 * says so: one that gives nothing (all filtered out) is asked again. A source that fails is left out
 * from there on (`failed`, with its error). Sources with nothing buffered are filled side by side
 * (another machine's answer does not wait for the one before it).
 */
export async function mergePast(sources: PastSource[], limit: number, failed?: (i: number, e: Error) => void): Promise<{ items: PastItem[]; more: boolean }> {
  const st = sources.map((s) => ({ s, buf: [] as PastItem[], done: false }));
  const out: PastItem[] = [];
  const refill = async (i: number) => {
    const x = st[i]!;
    for (let empty = 0; !x.buf.length && !x.done; empty++) {
      if (empty >= PAST_EMPTY_FILLS_MAX) {
        x.done = true;
        failed?.(i, new Error(`gave nothing ${PAST_EMPTY_FILLS_MAX} times without being done`));
        break;
      }
      try {
        const r = await x.s.fill(Math.max(1, limit - out.length));
        x.buf.push(...r.items);
        if (r.done) x.done = true;
      } catch (e) {
        x.done = true;
        failed?.(i, e as Error);
      }
    }
  };
  while (out.length < limit) {
    await Promise.all(st.map((_, i) => refill(i)));
    let best = -1;
    for (let i = 0; i < st.length; i++) {
      const h = st[i]!.buf[0];
      if (h && (best < 0 || pastAfter(st[best]!.buf[0]!.pos, h.pos))) best = i;
    }
    if (best < 0) break;
    out.push(st[best]!.buf.shift()!);
  }
  return { items: out, more: st.some((x) => x.buf.length > 0 || !x.done) };
}

/** `~` (and `~/…`) as this machine's home; anything else as it is. */
export function expandHome(p: string, home: string = homedir()): string {
  if (p === '~') return home;
  if (p.startsWith('~/')) return `${home}${p.slice(1)}`;
  return p;
}

/** `p` is `dir` or (with `under`) inside it; trailing slashes ignored. */
export function inPastDir(p: string, dir: string, under: boolean): boolean {
  const trim = (x: string) => (x.length > 1 ? x.replace(/\/+$/, '') : x);
  const d = trim(dir);
  const x = trim(p);
  if (x === d) return true;
  if (!under) return false;
  if (d === '/') return x.startsWith('/');
  return x.startsWith(`${d}/`);
}

const pad = (n: number) => String(n).padStart(2, '0');

/** When, as a listing says it: `today 10:02`, `yesterday 18:40`, `12-01 16:40` this year, else `2025-12-01` (this machine's time zone). */
export function pastWhen(ts: number, now: number = Date.now()): string {
  const d = new Date(ts);
  const n = new Date(now);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const day = (x: Date) => `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`;
  if (day(d) === day(n)) return `today ${hm}`;
  const y = new Date(now);
  y.setDate(y.getDate() - 1);
  if (day(d) === day(y)) return `yesterday ${hm}`;
  if (d.getFullYear() === n.getFullYear()) return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
  return day(d);
}

/**
 * What an entry is, as a listing says it: `idle (hosted s:coder:k3q…)` (`, archived` when put away,
 * feature `session.archive`), or `not hosted`, with `, live in herdr w1:p1` (or `, live d_…`: its
 * observed ref) while a terminal process holds it.
 */
export function pastState(e: PastSession): string {
  if (e.hosted) return `${e.hosted.state} (hosted ${e.hosted.sessionKey}${e.archived ? ', archived' : ''})`;
  const live = e.native?.live;
  if (!live) return 'not hosted';
  return `not hosted, live ${live.pane ? `in ${live.pane.mux} ${live.pane.id}` : live.ref}`;
}

/** A partial machine as a listing says it. */
export function pastPartialLine(p: { machine: string; reason: string; message?: string }): string {
  return p.message ?? `${p.machine}: ${p.reason}`;
}
