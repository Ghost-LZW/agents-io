import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * What the keeper last did and why it ended, kept on the slots volume (`<slotsDir>/keeper-last.json`) so it
 * outlives the process, the pod and its logs. The keeper rewrites the file at each step it takes and, when it
 * ends, adds `exit` before it stops anything; a keeper that was killed outright (SIGKILL, out of memory, its
 * pod or machine gone) leaves the record without `exit`, its last step still there. The next keeper files the
 * record into `<slotsDir>/keeper-history.jsonl` (the last {@link KEEPER_HISTORY_KEEP}) and says it where it
 * marks a release failed because its keeper died (`keeper_died_during_probation`).
 */
export const KEEPER_LAST_FILE = 'keeper-last.json';
export const KEEPER_HISTORY_FILE = 'keeper-history.jsonl';
/** Steps kept in one record. */
export const KEEPER_LAST_STEPS = 30;
/** Records kept in the history. */
export const KEEPER_HISTORY_KEEP = 50;

export interface KeeperStep {
  at: number;
  what: string;
  /** Keeper state at the step (`steady`, `probation`, ...). */
  state?: string;
}

export interface KeeperExitNote {
  at: number;
  /** Why the keeper is ending: `SIGTERM received`, `uncaught exception`, `keeper-reload ...`. */
  why: string;
  error?: string;
}

export interface KeeperLastRecord {
  v: 1;
  pid: number;
  keeperVersion?: string;
  startedAt: number;
  state?: string;
  activeSlot?: string | null;
  /** The release on probation at the last step, when there was one. */
  pending?: { slot: string; version: string; at: number };
  steps: KeeperStep[];
  exit?: KeeperExitNote;
}

export interface KeeperStepSnapshot {
  state?: string;
  activeSlot?: string | null;
  pending?: { slot: string; version: string; at: number };
}

export const keeperLastPath = (slotsDir: string): string => join(slotsDir, KEEPER_LAST_FILE);
export const keeperHistoryPath = (slotsDir: string): string => join(slotsDir, KEEPER_HISTORY_FILE);

function parseRecord(raw: unknown): KeeperLastRecord | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.pid !== 'number' || typeof r.startedAt !== 'number') return undefined;
  const steps = Array.isArray(r.steps)
    ? r.steps.filter(
        (s): s is KeeperStep =>
          !!s && typeof s === 'object' && typeof (s as KeeperStep).at === 'number' && typeof (s as KeeperStep).what === 'string',
      )
    : [];
  return { ...(r as unknown as KeeperLastRecord), v: 1, steps };
}

/** The record the running (or last) keeper keeps, or `undefined` when there is none or it cannot be read. */
export function readKeeperLast(slotsDir: string): KeeperLastRecord | undefined {
  const path = keeperLastPath(slotsDir);
  if (!existsSync(path)) return undefined;
  try {
    return parseRecord(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return undefined;
  }
}

/** Earlier keepers' records, oldest first. */
export function readKeeperHistory(slotsDir: string): KeeperLastRecord[] {
  const path = keeperHistoryPath(slotsDir);
  if (!existsSync(path)) return [];
  const out: KeeperLastRecord[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const rec = parseRecord(JSON.parse(line));
      if (rec) out.push(rec);
    } catch {
      // a torn line from a keeper killed mid-append
    }
  }
  return out;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** One line saying how a keeper ended and what it did last. */
export function describeKeeperEnd(rec: KeeperLastRecord): string {
  const who = `keeper pid ${rec.pid}${rec.keeperVersion ? ` v${rec.keeperVersion}` : ''}`;
  const last = rec.steps.at(-1);
  const lastText = last ? `; last: ${last.what} at ${iso(last.at)}` : '';
  if (rec.exit) {
    return `${who} ended: ${rec.exit.why}${rec.exit.error ? ` (${rec.exit.error})` : ''} at ${iso(rec.exit.at)}${lastText}`;
  }
  return `${who} ended without a word (killed outright: SIGKILL, out of memory, or its pod or machine went away)${lastText}`;
}

export interface KeeperExitRecorderOptions {
  keeperVersion?: string;
  pid?: number;
  now?: () => number;
  /** False once the slots dir is no longer this keeper's: nothing is written then. */
  canWrite?: () => boolean;
}

/**
 * Keeps `keeper-last.json` for one keeper. Every write is synchronous (it must land even when the process ends
 * right after) and never throws: a record that cannot be written never stops the keeper.
 */
export class KeeperExitRecorder {
  private rec: KeeperLastRecord | null = null;
  private lastKey: string | undefined;

  constructor(
    private readonly slotsDir: string,
    private readonly opts: KeeperExitRecorderOptions = {},
  ) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /**
   * Take the record over once this keeper owns the slots dir: the previous keeper's record goes into the
   * history and is returned.
   */
  begin(): KeeperLastRecord | undefined {
    const previous = readKeeperLast(this.slotsDir);
    if (previous && this.writable()) {
      try {
        appendFileSync(keeperHistoryPath(this.slotsDir), JSON.stringify(previous) + '\n', { mode: 0o600 });
        this.trimHistory();
      } catch {
        // the history is a courtesy
      }
    }
    this.rec = {
      v: 1,
      pid: this.opts.pid ?? process.pid,
      ...(this.opts.keeperVersion ? { keeperVersion: this.opts.keeperVersion } : {}),
      startedAt: this.now(),
      steps: [],
    };
    this.lastKey = undefined;
    this.write();
    return previous;
  }

  /**
   * Note a step. A step with the same `key` as the one before replaces it (progress of one stage), so a long
   * start does not push everything else out.
   */
  step(what: string, snap: KeeperStepSnapshot = {}, key?: string): void {
    const rec = this.rec;
    if (!rec) return;
    const step: KeeperStep = { at: this.now(), what, ...(snap.state ? { state: snap.state } : {}) };
    if (key !== undefined && key === this.lastKey && rec.steps.length > 0) rec.steps[rec.steps.length - 1] = step;
    else rec.steps.push(step);
    this.lastKey = key;
    if (rec.steps.length > KEEPER_LAST_STEPS) rec.steps.splice(0, rec.steps.length - KEEPER_LAST_STEPS);
    if (snap.state !== undefined) rec.state = snap.state;
    if (snap.activeSlot !== undefined) rec.activeSlot = snap.activeSlot;
    if (snap.pending) rec.pending = snap.pending;
    else if ('pending' in snap) delete rec.pending;
    this.write();
  }

  /**
   * Say why the keeper is ending. The first reason stands; later ones (the process exiting after it) do not replace
   * it, unless `replace` (what was said turned out wrong: an exec that failed).
   */
  exit(why: string, err?: unknown, opts: { replace?: boolean } = {}): void {
    const rec = this.rec;
    if (!rec || (rec.exit && !opts.replace)) return;
    const error = err === undefined ? undefined : err instanceof Error ? err.message : String(err);
    rec.exit = { at: this.now(), why, ...(error ? { error } : {}) };
    this.write();
  }

  get record(): KeeperLastRecord | null {
    return this.rec;
  }

  private writable(): boolean {
    try {
      return this.opts.canWrite?.() ?? true;
    } catch {
      return false;
    }
  }

  private write(): void {
    if (!this.rec || !this.writable()) return;
    const path = keeperLastPath(this.slotsDir);
    const tmp = `${path}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(this.rec, null, 2) + '\n', { mode: 0o600 });
      renameSync(tmp, path);
    } catch {
      // the slots dir is gone or full: the keeper goes on
    }
  }

  private trimHistory(): void {
    const path = keeperHistoryPath(this.slotsDir);
    const lines = readFileSync(path, 'utf8').split('\n').filter((l) => l.trim());
    if (lines.length <= KEEPER_HISTORY_KEEP) return;
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, lines.slice(-KEEPER_HISTORY_KEEP).join('\n') + '\n', { mode: 0o600 });
    renameSync(tmp, path);
  }
}
