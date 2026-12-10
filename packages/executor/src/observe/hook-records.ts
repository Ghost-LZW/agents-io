import { readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { ObservedKind } from './bind.js';

/*
 * What the harnesses' session hooks wrote (`session-hooks.ts`): one file per harness and session,
 * `<harness>.<session>.json`, rewritten at each start, `/new`, `/clear`, resume (and for agy each
 * model call), holding the processes the hook ran under, its parent first. The process that reported
 * is the first harness process in that chain (with the same harness right above it, the outermost
 * of them: a wrapper, the TUI above its helper), or the Codex app-server that ran the hook for a TUI
 * it serves. A record is never taken for a process that started after it was written (the pid was
 * reused), and one whose processes are all gone is deleted.
 */

export interface HookRecord {
  /** The file's name. */
  name: string;
  harness: ObservedKind;
  event?: string;
  /** Claude Code's and Codex's SessionStart `source`: `startup`, `resume`, `clear`, `compact`, `fork`. */
  source?: string;
  session: string;
  pids: number[];
  /** When it was written (the file's mtime), epoch ms. */
  atMs: number;
}

const KINDS = new Set<string>(['claude-code', 'codex', 'agy']);
const ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;
const WORD = /^[A-Za-z_]{0,32}$/;
/** At most this many records are read per scan (the newest). */
export const MAX_HOOK_RECORDS = 2048;
/** A record whose processes are all gone is kept this long (a scan in between the hook and its harness showing up). */
const GONE_GRACE_MS = 60_000;

/** The records in `dir`, newest first; a file that is not one is skipped (and left alone). `cache` keeps parsed files by name and mtime. */
export function readHookRecords(dir: string, cache: Map<string, { mtimeMs: number; rec: HookRecord | undefined }>): HookRecord[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith('.json') && !n.startsWith('.'));
  } catch {
    cache.clear();
    return [];
  }
  const seen = new Set<string>();
  const out: HookRecord[] = [];
  const stats: { name: string; mtimeMs: number }[] = [];
  for (const name of names) {
    try {
      stats.push({ name, mtimeMs: statSync(join(dir, name)).mtimeMs });
    } catch {}
  }
  stats.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const { name, mtimeMs } of stats.slice(0, MAX_HOOK_RECORDS)) {
    seen.add(name);
    const had = cache.get(name);
    if (had && had.mtimeMs === mtimeMs) {
      if (had.rec) out.push(had.rec);
      continue;
    }
    let rec: HookRecord | undefined;
    try {
      const raw = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Record<string, unknown>;
      const pids = Array.isArray(raw.pids) ? raw.pids.filter((p): p is number => Number.isInteger(p) && (p as number) > 1).slice(0, 32) : [];
      const harness = String(raw.harness);
      const session = typeof raw.session === 'string' ? raw.session : '';
      if (raw.v === 1 && KINDS.has(harness) && ID.test(session) && pids.length) {
        rec = {
          name,
          harness: harness as ObservedKind,
          session,
          pids,
          atMs: mtimeMs,
          ...(typeof raw.event === 'string' && raw.event && WORD.test(raw.event) ? { event: raw.event } : {}),
          ...(typeof raw.source === 'string' && raw.source && WORD.test(raw.source) ? { source: raw.source } : {}),
        };
      }
    } catch {}
    cache.set(name, { mtimeMs, rec });
    if (rec) out.push(rec);
  }
  for (const name of [...cache.keys()]) if (!seen.has(name)) cache.delete(name);
  return out;
}

/** The processes a record can name, as discovery lists them (`ps`). */
export interface HookRow {
  pid: number;
  ppid: number;
  startSec: number;
  command: string;
}

/** Who a record is from: a harness process (`owner`, `pid:<pid>:<start>`), or a Codex app-server (`server`, its pid). */
export type HookReporter = { owner: string; pid: number } | { server: number };

/**
 * The reporter of `rec` among the live processes: the first process of its chain that is a harness
 * (`harnessOf`) or a Codex app-server, climbing from a harness to the outermost of the same harness
 * right above it. None when the chain names no live one, or that one started after the record.
 */
export function hookReporter(
  rec: HookRecord,
  byPid: ReadonlyMap<number, HookRow>,
  harnessOf: (command: string) => ObservedKind | undefined,
  isCodexAppServer: (command: string) => boolean,
): HookReporter | undefined {
  const atSec = rec.atMs / 1000;
  for (const pid of rec.pids) {
    const row = byPid.get(pid);
    if (!row) continue;
    // A pid in the chain reused since: nothing of this chain is that process.
    if (row.startSec > atSec + 1) return undefined;
    if (rec.harness === 'codex' && isCodexAppServer(row.command)) return { server: row.pid };
    const kind = harnessOf(row.command);
    if (kind === undefined) continue;
    if (kind !== rec.harness) return undefined;
    let top = row;
    for (let i = 0; i < 8; i++) {
      const up = byPid.get(top.ppid);
      if (!up || up.pid === top.pid || harnessOf(up.command) !== kind) break;
      top = up;
    }
    return { owner: `pid:${top.pid}:${top.startSec}`, pid: top.pid };
  }
  return undefined;
}

/** Delete the records none of whose processes lives any more (after a grace), so the directory holds the live ones. */
export function pruneHookRecords(dir: string, recs: readonly HookRecord[], live: (rec: HookRecord) => boolean, now: number): void {
  for (const r of recs) {
    if (now - r.atMs < GONE_GRACE_MS || live(r)) continue;
    try {
      unlinkSync(join(dir, r.name));
    } catch {}
  }
}
