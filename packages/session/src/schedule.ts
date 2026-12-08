import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { restoreEach, restoreEachAsync, type InputRecord, type Origin, type ReplyRoute, type RestoreLog, type ScheduleDraft, type ScheduleWhen, type TimerPauseReason, type WakeStanding } from '@agents-io/protocol';
import type { CommandHooks, CommandResult, Lane } from './lane.js';

/*
 * Schedules (docs/design/schedules): at a set time the daemon puts one input into a
 * session (a turn), sends one message, or hands one item to the host.
 *
 * `ScheduleRegistry` keeps the definitions and when each fires next (SQLite, next to
 * the log), plus a pending marker per firing so a firing cut off by a crash is redone
 * with the same input id (SC-1). `ScheduleDispatcher` runs one timer for the nearest
 * `nextAt`, fires what is due, and on start handles what was missed while stopped
 * (`missed`: once or skip, SC-2). A firing that fails for good (`FinalFiringError`) is over;
 * one that fails otherwise is tried again after a growing delay (SC-1). One that fails for good
 * because who set it cannot send now (`keep`: a peer whose module does not act for it, SC-3) keeps
 * a schedule that has no next time at that time, for the next start (SC-2).
 */

export type { ScheduleDraft, ScheduleWhen };
export type ScheduleAction = NonNullable<ScheduleDraft['action']>;

export interface Schedule extends Required<Pick<ScheduleDraft, 'when' | 'text'>> {
  id: string;
  action: ScheduleAction;
  target?: { sessionKey: string };
  route?: ReplyRoute;
  missed: 'once' | 'skip';
  until?: number;
  note?: string;
  meta?: Record<string, string>;
  /** `creatorOf(origin)`: a principal id, `session:<key>` for an agent, `host:<name>`, `config`. */
  createdBy: string;
  /**
   * A peer's (an agent outside this daemon): the module it was set through (`KernelContext.schedules.addAs`).
   * It fires only through that module, as the peer, never as the daemon (SC-3).
   */
  module?: string;
  createdAt: number;
  /**
   * Next time it fires (Unix ms); null: it will not fire again. A time already past with `lastFailure`
   * at it: a firing that failed for good but kept its schedule (`FinalFiringError.keep`), fired again
   * at the next start, as a missed one (SC-2).
   */
  nextAt: number | null;
  lastFiredAt?: number;
  /** Its latest firing failed for good (SC-1): when it was due, when it failed, why. Gone once a firing is delivered. */
  lastFailure?: ScheduleFailure;
  /** Feature `timers.wake`: schedule is paused and will not fire until resumed. */
  paused?: boolean;
  pausedAt?: number;
  pauseReason?: TimerPauseReason;
  /** Kernel-computed wake standing captured at arm time for `action: 'turn'` schedules. */
  wakeStanding?: WakeStanding;
}

/** Why a firing did not go out (`Schedule.lastFailure`). */
export interface ScheduleFailure {
  scheduledAt: number;
  at: number;
  reason: string;
}

export class ScheduleError extends Error {
  override name = 'ScheduleError';
  constructor(
    readonly code: 'invalid' | 'forbidden' | 'not_found' | 'expired',
    message: string,
  ) {
    super(message);
  }
}

/**
 * A firing that trying again cannot deliver: held or denied by the host, a route no longer in an
 * external client's scope, no running channel, a send the channel rejected. Thrown by `send`,
 * `toHost` or a lane, it ends the firing (`ScheduleDispatcherOptions.onFailed`); any error with
 * `final: true` counts the same (a module's, which does not import this class).
 *
 * `keep`: who set the schedule cannot send now, and may at a later start (a peer whose module is off,
 * not registered, or does not act for it: SC-3). The firing ends all the same, but a schedule with no
 * next time (a one-shot, or past its `until`) is not deleted: it stays at this firing's time, is not
 * fired again in this process, and at the next start is a missed firing (SC-2). Any error with
 * `final: true` and `keep: true` counts the same.
 */
export class FinalFiringError extends Error {
  override name = 'FinalFiringError';
  readonly final = true;
  readonly keep: boolean;
  constructor(message: string, o: { keep?: boolean } = {}) {
    super(message);
    this.keep = o.keep === true;
  }
}

/** The error ends its firing (`FinalFiringError`, or any error with `final: true`). */
export function isFinalFiring(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { final?: unknown }).final === true;
}

/** The error ends its firing and keeps its schedule (`FinalFiringError.keep`, or any error with `final: true` and `keep: true`). */
export function keepsSchedule(e: unknown): boolean {
  return isFinalFiring(e) && (e as { keep?: unknown }).keep === true;
}

// ---- cron -------------------------------------------------------------------------------------

interface CronFields {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  /** Both day fields restricted: a day matches either (classic cron). */
  domStar: boolean;
  dowStar: boolean;
}

const RANGES: [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

/** Five-field cron (`m h dom mon dow`): `*`, lists, ranges, steps; dow 0 and 7 are Sunday. */
export function parseCron(expr: string): CronFields {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new ScheduleError('invalid', `cron needs five fields (minute hour day month weekday), got ${JSON.stringify(expr)}`);
  const sets = parts.map((p, i) => {
    const [lo, hi] = RANGES[i]!;
    const out = new Set<number>();
    for (const item of p.split(',')) {
      const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(item);
      if (!m) throw new ScheduleError('invalid', `cron field ${i + 1} ${JSON.stringify(p)} is not *, a number, a range or a step`);
      const step = m[2] ? Number(m[2]) : 1;
      if (step < 1) throw new ScheduleError('invalid', `cron step must be at least 1 in ${JSON.stringify(p)}`);
      let a = lo;
      let b = hi;
      if (m[1] !== '*') {
        const [x, y] = m[1]!.split('-').map(Number) as [number, number | undefined];
        a = x;
        b = y ?? (m[2] ? hi : x);
      }
      if (a < lo || b > hi || a > b) throw new ScheduleError('invalid', `cron field ${i + 1} ${JSON.stringify(p)} is outside ${lo}-${hi}`);
      for (let v = a; v <= b; v += step) out.add(i === 4 && v === 7 ? 0 : v);
    }
    return out;
  });
  return {
    minute: sets[0]!,
    hour: sets[1]!,
    dom: sets[2]!,
    month: sets[3]!,
    dow: sets[4]!,
    domStar: parts[2] === '*',
    dowStar: parts[4] === '*',
  };
}

/** Wall-clock fields of `ms` in `tz`. */
function wall(ms: number, tz: string): { y: number; mo: number; d: number; h: number; mi: number; dow: number } {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'short',
  }).formatToParts(new Date(ms));
  const get = (t: string) => f.find((p) => p.type === t)?.value ?? '';
  const dows: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { y: Number(get('year')), mo: Number(get('month')), d: Number(get('day')), h: Number(get('hour')), mi: Number(get('minute')), dow: dows[get('weekday')] ?? 0 };
}

export function checkTimeZone(tz: string): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    throw new ScheduleError('invalid', `time zone ${JSON.stringify(tz)} is not known`);
  }
}

/**
 * The first minute after `after` (Unix ms) that matches, in `tz`. Walks minute by minute with
 * skips (an hour or a day at a time when those fields do not match); null if none within ~5 years.
 */
export function nextCron(expr: string, tz: string, after: number): number | null {
  const c = parseCron(expr);
  checkTimeZone(tz);
  let t = Math.floor(after / 60_000) * 60_000 + 60_000;
  const end = after + 5 * 366 * 24 * 3600_000;
  while (t <= end) {
    const w = wall(t, tz);
    const dayOk = c.domStar && c.dowStar ? true : c.domStar ? c.dow.has(w.dow) : c.dowStar ? c.dom.has(w.d) : c.dom.has(w.d) || c.dow.has(w.dow);
    if (!c.month.has(w.mo) || !dayOk) {
      t += ((23 - w.h) * 60 + (60 - w.mi)) * 60_000; // to the next local midnight
      continue;
    }
    if (!c.hour.has(w.h)) {
      t += (60 - w.mi) * 60_000; // to the next hour
      continue;
    }
    if (c.minute.has(w.mi)) return t;
    t += 60_000;
  }
  return null;
}

/** When a schedule fires next after `after`; null when it never will. */
export function nextFire(when: ScheduleWhen, after: number, defaultTz: string, createdAt: number): number | null {
  if ('cron' in when) return nextCron(when.cron, when.tz ?? defaultTz, after);
  if ('everyMinutes' in when) {
    const period = Math.round(when.everyMinutes * 60_000);
    const n = Math.floor((after - createdAt) / period) + 1;
    return createdAt + n * period;
  }
  const at = typeof when.at === 'number' ? when.at : Date.parse(when.at);
  return at > after ? at : null;
}

/** Checks a draft's shape (not who may create it); throws ScheduleError. */
export function checkDraft(d: ScheduleDraft, defaultTz: string): void {
  if (!d || typeof d !== 'object') throw new ScheduleError('invalid', 'a schedule is an object');
  if (d.id !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(d.id)) throw new ScheduleError('invalid', `id ${JSON.stringify(d.id)}: letters, digits, . _ : - (at most 64)`);
  if (typeof d.text !== 'string' || !d.text.trim()) throw new ScheduleError('invalid', 'text is required');
  const action = d.action ?? 'turn';
  if (!['turn', 'message', 'host'].includes(action)) throw new ScheduleError('invalid', 'action is turn, message or host');
  if (action === 'turn' && !d.target?.sessionKey) throw new ScheduleError('invalid', 'action turn needs target.sessionKey');
  if (action === 'message' && !d.route) throw new ScheduleError('invalid', 'action message needs a route');
  if (d.missed !== undefined && d.missed !== 'once' && d.missed !== 'skip') throw new ScheduleError('invalid', 'missed is once or skip');
  const w = d.when as Record<string, unknown> | undefined;
  if (!w || typeof w !== 'object') throw new ScheduleError('invalid', 'when is { cron, tz? }, { at } or { everyMinutes }');
  const keys = ['cron', 'at', 'everyMinutes'].filter((k) => w[k] !== undefined);
  if (keys.length !== 1) throw new ScheduleError('invalid', 'when has exactly one of cron, at, everyMinutes');
  if (typeof w.cron === 'string') {
    parseCron(w.cron);
    checkTimeZone(typeof w.tz === 'string' ? w.tz : defaultTz);
  } else if (w.cron !== undefined) throw new ScheduleError('invalid', 'when.cron is a string');
  if (w.at !== undefined && !Number.isFinite(typeof w.at === 'number' ? w.at : Date.parse(String(w.at))))
    throw new ScheduleError('invalid', `when.at ${JSON.stringify(w.at)} is not a time (ISO 8601 or Unix ms)`);
  if (w.everyMinutes !== undefined && !(typeof w.everyMinutes === 'number' && w.everyMinutes >= 1))
    throw new ScheduleError('invalid', 'when.everyMinutes is a number of at least 1');
}

/** The shortest period between two firings, in minutes (a cron: its tightest gap over the next day). */
export function shortestMinutes(when: ScheduleWhen, defaultTz: string, now: number): number {
  if ('everyMinutes' in when) return when.everyMinutes;
  if ('at' in when) return Infinity;
  let prev = nextCron(when.cron, when.tz ?? defaultTz, now);
  let min = Infinity;
  for (let i = 0; prev !== null && i < 64; i++) {
    const n = nextCron(when.cron, when.tz ?? defaultTz, prev);
    if (n === null || n - now > 2 * 24 * 3600_000) break;
    min = Math.min(min, (n - prev) / 60_000);
    prev = n;
  }
  return min;
}

// ---- registry ---------------------------------------------------------------------------------

export type ScheduleChangeAction = 'put' | 'paused' | 'resumed' | 'removed' | 'fired' | 'updated';

export interface ScheduleChange {
  action: ScheduleChangeAction;
  scheduleId: string;
  sessionKey?: string;
  schedule?: Schedule;
  ts: number;
}

export interface ScheduleRegistryOptions {
  path?: string;
  db?: DatabaseSync;
  now?: () => number;
  /** For cron schedules without `tz` (default: the process's). */
  timeZone?: string;
  /**
   * Called strictly post-commit whenever a schedule is created/replaced (`put`), paused (`paused`),
   * resumed (`resumed`), removed (`removed`), fired (`fired`), or updated (`updated`, e.g. `lastFailure`
   * or skipped firing).
   */
  onScheduleChange?: (ev: ScheduleChange) => void;
  log?: RestoreLog;
}

export class ScheduleRegistry {
  readonly db: DatabaseSync;
  readonly timeZone: string;
  private readonly owned: boolean;
  private readonly now: () => number;
  private readonly onScheduleChange?: (ev: ScheduleChange) => void;
  private readonly logFn?: RestoreLog;

  constructor(o: ScheduleRegistryOptions = {}) {
    this.owned = !o.db;
    this.db = o.db ?? new DatabaseSync(o.path ?? ':memory:');
    this.now = o.now ?? Date.now;
    this.timeZone = o.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    this.onScheduleChange = o.onScheduleChange;
    this.logFn = o.log;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schedules (id TEXT PRIMARY KEY, def TEXT NOT NULL, next_at INTEGER, last_fired_at INTEGER);
      CREATE INDEX IF NOT EXISTS schedules_next ON schedules(next_at);
      CREATE TABLE IF NOT EXISTS schedule_firing (id TEXT NOT NULL, scheduled_at INTEGER NOT NULL, PRIMARY KEY (id, scheduled_at));
    `);
  }

  close(): void {
    if (this.owned) this.db.close();
  }

  private emitChange(action: ScheduleChangeAction, scheduleId: string, sessionKey: string | undefined, schedule: Schedule | undefined, ts: number): void {
    if (!this.onScheduleChange) return;
    try {
      this.onScheduleChange({
        action,
        scheduleId,
        ...(sessionKey ? { sessionKey } : {}),
        ...(schedule !== undefined ? { schedule } : {}),
        ts,
      });
    } catch {
      // listener failure must not break schedule persistence
    }
  }

  private row(r: Record<string, unknown> | undefined): Schedule | undefined {
    if (!r) return undefined;
    const s = JSON.parse(String(r.def)) as Schedule;
    s.nextAt = r.next_at === null ? null : Number(r.next_at);
    if (r.last_fired_at !== null && r.last_fired_at !== undefined) s.lastFiredAt = Number(r.last_fired_at);
    return s;
  }

  get(id: string): Schedule | undefined {
    return this.row(this.db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as Record<string, unknown> | undefined);
  }

  list(): Schedule[] {
    const out: Schedule[] = [];
    restoreEach(
      this.db.prepare('SELECT * FROM schedules ORDER BY id').all() as Record<string, unknown>[],
      (r) => {
        const s = this.row(r);
        if (s) out.push(s);
      },
      { kind: 'schedule', keyOf: (r) => String(r.id ?? '<schedule>'), ...(this.logFn ? { log: this.logFn } : {}) },
    );
    return out;
  }

  /** Adds or replaces a schedule; returns it with its first `nextAt`. `module`: a peer's, the module it is set through (`Schedule.module`). */
  put(d: ScheduleDraft, createdBy: string, id?: string, module?: string, wakeStanding?: WakeStanding): Schedule {
    checkDraft(d, this.timeZone);
    const now = this.now();
    const s: Schedule = {
      id: d.id ?? id ?? `sc_${randomUUID().slice(0, 8)}`,
      when: d.when,
      action: d.action ?? 'turn',
      ...(d.target ? { target: d.target } : {}),
      ...(d.route ? { route: d.route } : {}),
      text: d.text,
      missed: d.missed ?? 'once',
      ...(d.until !== undefined ? { until: d.until } : {}),
      ...(d.note ? { note: d.note } : {}),
      ...(d.meta ? { meta: d.meta } : {}),
      createdBy,
      ...(module !== undefined ? { module } : {}),
      ...(wakeStanding !== undefined ? { wakeStanding } : {}),
      createdAt: now,
      nextAt: null,
    };
    s.nextAt = this.upcoming(s, now);
    this.db.prepare('INSERT OR REPLACE INTO schedules (id, def, next_at, last_fired_at) VALUES (?, ?, ?, NULL)').run(s.id, definition(s), s.nextAt);
    this.emitChange('put', s.id, s.target?.sessionKey, s, now);
    return s;
  }

  remove(id: string): boolean {
    const existing = this.get(id);
    this.db.prepare('DELETE FROM schedule_firing WHERE id = ?').run(id);
    const removed = Number(this.db.prepare('DELETE FROM schedules WHERE id = ?').run(id).changes) > 0;
    if (removed) {
      this.emitChange('removed', id, existing?.target?.sessionKey, undefined, this.now());
    }
    return removed;
  }

  /** The next firing after `after`, or null (past `until`, a fired one-shot). */
  upcoming(s: Schedule, after: number): number | null {
    const n = nextFire(s.when, after, this.timeZone, s.createdAt);
    return n === null || (s.until !== undefined && n > s.until) ? null : n;
  }

  /** The nearest `nextAt` of all non-paused schedules except `except` (ids), or undefined. */
  nearest(except: readonly string[] = []): number | undefined {
    const not = except.length ? ` AND id NOT IN (${except.map(() => '?').join(', ')})` : '';
    const rows = this.db.prepare(`SELECT id, def, next_at FROM schedules WHERE next_at IS NOT NULL${not} ORDER BY next_at ASC`).all(...except) as { id: string; def: string; next_at: number }[];
    let earliest: number | undefined;
    restoreEach(
      rows,
      (r) => {
        if (earliest !== undefined) return;
        const def = JSON.parse(String(r.def)) as { paused?: boolean };
        if (!def.paused) earliest = Number(r.next_at);
      },
      { kind: 'schedule', keyOf: (r) => r.id, ...(this.logFn ? { log: this.logFn } : {}) },
    );
    return earliest;
  }

  due(now: number): Schedule[] {
    const out: Schedule[] = [];
    restoreEach(
      this.db.prepare('SELECT * FROM schedules WHERE next_at IS NOT NULL AND next_at <= ? ORDER BY next_at').all(now) as Record<string, unknown>[],
      (r) => {
        const s = this.row(r);
        if (s && !s.paused) out.push(s);
      },
      { kind: 'schedule', keyOf: (r) => String(r.id ?? '<schedule>'), ...(this.logFn ? { log: this.logFn } : {}) },
    );
    return out;
  }

  /**
   * Pause a schedule atomically inside one `SAVEPOINT`: records `paused`, `pausedAt`, and
   * `pauseReason` in `def`, and deletes any pending `schedule_firing` row so a paused schedule
   * cannot fire on restart or pending retry.
   */
  pause(id: string, reason: TimerPauseReason = 'owner'): Schedule {
    this.db.exec('SAVEPOINT sc_pause');
    let transitioned = false;
    let out: Schedule;
    try {
      const s = this.get(id);
      if (!s) throw new ScheduleError('not_found', `no schedule ${id}`);
      this.db.prepare('DELETE FROM schedule_firing WHERE id = ?').run(id);
      if (!s.paused) {
        const now = this.now();
        const updated: Schedule = { ...s, paused: true, pausedAt: now, pauseReason: reason };
        this.db.prepare('UPDATE schedules SET def = ? WHERE id = ?').run(definition(updated), id);
        transitioned = true;
      }
      out = this.get(id)!;
      this.db.exec('RELEASE sc_pause');
    } catch (e) {
      try {
        this.db.exec('ROLLBACK TO sc_pause');
        this.db.exec('RELEASE sc_pause');
      } catch {}
      throw e;
    }
    if (transitioned) {
      this.emitChange('paused', out.id, out.target?.sessionKey, out, out.pausedAt ?? this.now());
    }
    return out;
  }

  /**
   * Resume a paused schedule: computes the next upcoming time after `now`. If none exists (a
   * one-shot `{ at }` whose time already passed while paused, or a recurring schedule past `until`),
   * throws `ScheduleError('expired')` and leaves the row paused.
   */
  resume(id: string): Schedule {
    this.db.exec('SAVEPOINT sc_resume');
    let out: Schedule;
    let resumedAt: number | undefined;
    try {
      const s = this.get(id);
      if (!s) throw new ScheduleError('not_found', `no schedule ${id}`);
      if (!s.paused) {
        this.db.exec('RELEASE sc_resume');
        return s;
      }
      const now = this.now();
      const next = this.upcoming(s, now);
      if (next === null) {
        throw new ScheduleError('expired', `schedule ${id} has no upcoming firing time after ${new Date(now).toISOString()} and cannot be resumed; remove or replace it`);
      }
      const { paused: _p, pausedAt: _pa, pauseReason: _pr, ...rest } = s;
      const updated: Schedule = { ...rest, nextAt: next };
      this.db.prepare('UPDATE schedules SET def = ?, next_at = ? WHERE id = ?').run(definition(updated), next, id);
      out = this.get(id)!;
      resumedAt = now;
      this.db.exec('RELEASE sc_resume');
    } catch (e) {
      try {
        this.db.exec('ROLLBACK TO sc_resume');
        this.db.exec('RELEASE sc_resume');
      } catch {}
      throw e;
    }
    this.emitChange('resumed', out.id, out.target?.sessionKey, out, resumedAt);
    return out;
  }

  /** Pause all active agent-created self-turn schedules targeting `sessionKey`. */
  pauseAgentTurnSchedulesForSession(sessionKey: string, reason: TimerPauseReason = 'self_wake_limit'): Schedule[] {
    const creator = `session:${sessionKey}`;
    const targets = this.list().filter((s) => !s.paused && s.action === 'turn' && s.createdBy === creator && s.target?.sessionKey === sessionKey);
    const paused: Schedule[] = [];
    for (const s of targets) {
      paused.push(this.pause(s.id, reason));
    }
    return paused;
  }

  /** Marks a firing begun (before it is delivered): a crash leaves it here to be redone. */
  begin(id: string, scheduledAt: number): void {
    this.db.prepare('INSERT OR IGNORE INTO schedule_firing (id, scheduled_at) VALUES (?, ?)').run(id, scheduledAt);
  }

  pending(): { id: string; scheduledAt: number }[] {
    return (this.db.prepare('SELECT id, scheduled_at FROM schedule_firing ORDER BY scheduled_at').all() as { id: string; scheduled_at: number }[]).map((r) => ({ id: r.id, scheduledAt: Number(r.scheduled_at) }));
  }

  /** Remove a single pending firing marker (e.g. when a pre-delivery guard skips without pausing). */
  clearPendingFiring(id: string, scheduledAt: number): void {
    this.db.prepare('DELETE FROM schedule_firing WHERE id = ? AND scheduled_at = ?').run(id, scheduledAt);
  }

  /** The firing is delivered: its marker goes and the schedule moves to its next time (or is removed); an earlier failure is forgotten. */
  end(id: string, scheduledAt: number, firedAt: number): void {
    this.over(id, scheduledAt, firedAt, true);
  }

  /**
   * The firing failed for good: over as `end`, except that the schedule keeps its last firing (this
   * one did not fire) and, with `reason`, says why (`lastFailure`). With `keep` (`FinalFiringError.keep`)
   * a schedule with no next time is not removed but stays at this firing's time; true when it did.
   */
  fail(id: string, scheduledAt: number, now: number, reason?: string, keep = false): boolean {
    return this.over(id, scheduledAt, now, false, reason, keep);
  }

  /** Ends the firing; true when the schedule stayed at its time (failed, `keep`, no next time). */
  private over(id: string, scheduledAt: number, at: number, fired: boolean, reason?: string, keep = false): boolean {
    let stays = false;
    let prev: Schedule | undefined;
    let deleted = false;
    let updated: Schedule | undefined;
    this.db.exec('SAVEPOINT sc_end');
    try {
      this.db.prepare('DELETE FROM schedule_firing WHERE id = ? AND scheduled_at = ?').run(id, scheduledAt);
      const s = this.get(id);
      prev = s;
      if (s) {
        let next = this.upcoming(s, Math.max(scheduledAt, at));
        if (next === null && !fired && keep) {
          next = scheduledAt;
          stays = true;
        }
        if (next === null) {
          this.db.prepare('DELETE FROM schedules WHERE id = ?').run(id);
          deleted = true;
        } else if (fired) {
          // Preserve a post-admission wake start failure (`recordWakeFailure`) recorded synchronously for this same `scheduledAt`.
          const preserveFailure = s.lastFailure !== undefined && s.lastFailure.scheduledAt === scheduledAt;
          const nextDef = preserveFailure ? s : (({ lastFailure: _f, ...rest }) => rest)(s);
          this.db.prepare('UPDATE schedules SET next_at = ?, last_fired_at = ?, def = ? WHERE id = ?').run(
            next,
            preserveFailure ? (s.lastFiredAt ?? null) : at,
            definition(nextDef),
            id,
          );
          updated = this.get(id);
        } else if (reason !== undefined) {
          this.db.prepare('UPDATE schedules SET next_at = ?, def = ? WHERE id = ?').run(next, definition({ ...s, lastFailure: { scheduledAt, at, reason } }), id);
          updated = this.get(id);
        } else {
          this.db.prepare('UPDATE schedules SET next_at = ? WHERE id = ?').run(next, id);
          updated = this.get(id);
        }
      }
      this.db.exec('RELEASE sc_end');
    } catch (e) {
      this.db.exec('ROLLBACK TO sc_end');
      this.db.exec('RELEASE sc_end');
      throw e;
    }
    if (prev) {
      const sessionKey = prev.target?.sessionKey;
      if (fired) {
        const { lastFailure: _f, ...prevClean } = prev;
        const firedView: Schedule = updated ?? { ...prevClean, nextAt: null, lastFiredAt: at };
        this.emitChange('fired', id, sessionKey, firedView, at);
        if (deleted) {
          this.emitChange('removed', id, sessionKey, undefined, at);
        }
      } else if (deleted) {
        this.emitChange('removed', id, sessionKey, undefined, at);
      } else if (updated) {
        this.emitChange('updated', id, sessionKey, updated, at);
      }
    }
    return stays;
  }

  /**
   * Record a post-admission turn start failure (`input.rejected` / `start_failed`) onto `lastFailure`
   * if the schedule still exists (e.g. recurring or kept). Returns `true` if updated.
   */
  recordWakeFailure(id: string, scheduledAt: number, at: number, reason: string): boolean {
    const s = this.get(id);
    if (!s) return false;
    if (s.lastFailure && s.lastFailure.scheduledAt === scheduledAt) return false;
    this.db.prepare('UPDATE schedules SET def = ? WHERE id = ?').run(definition({ ...s, lastFailure: { scheduledAt, at, reason } }), id);
    const updated = this.get(id);
    if (updated) {
      this.emitChange('updated', id, updated.target?.sessionKey, updated, at);
    }
    return true;
  }

  /** A missed firing that is skipped: the schedule moves on without firing. */
  skip(id: string, now: number): void {
    const s = this.get(id);
    if (!s) return;
    const next = this.upcoming(s, now);
    if (next === null) this.remove(id);
    else {
      this.db.prepare('UPDATE schedules SET next_at = ? WHERE id = ?').run(next, id);
      const updated = this.get(id);
      if (updated) this.emitChange('updated', id, updated.target?.sessionKey, updated, now);
    }
  }
}

/** What the `def` column keeps of a schedule: all but `nextAt` and `lastFiredAt` (their own columns). */
function definition(s: Schedule): string {
  const { nextAt: _n, lastFiredAt: _l, ...def } = s;
  return JSON.stringify(def);
}

// ---- dispatcher -------------------------------------------------------------------------------

export interface ScheduleDispatcherOptions {
  registry: ScheduleRegistry;
  lanes: (sessionKey: string) => Lane | Promise<Lane>;
  /** Where a turn's answer goes when the schedule names no route (the session's home route). */
  replyRoute?: (sessionKey: string) => ReplyRoute | null | Promise<ReplyRoute | null>;
  /** action message: send it (through the outbox, operationId given). */
  send?: (s: Schedule, operationId: string) => Promise<void>;
  /** action host: hand it to the host (its inbound queue). */
  toHost?: (s: Schedule, input: InputRecord) => Promise<void>;
  now?: () => number;
  /**
   * A firing failed and is tried again (in `retryInMs`, and at the next start; `id` `*` with no
   * delay: the dispatcher's own failure).
   */
  onError?: (err: unknown, id: string, retryInMs?: number) => void;
  /** A firing failed for good (`isFinalFiring`): it is over, not tried again (`kept`: until the next start, `FinalFiringError.keep`); record it here. */
  onFailed?: (s: Schedule, scheduledAt: number, err: unknown, kept: boolean) => void;
  /** Called after a firing succeeds (for forwarding timer events to schedule watches). */
  onFired?: (s: Schedule, input: InputRecord, scheduledAt: number) => void;
  /**
   * Optional pre-delivery hook for `action: 'turn'` schedules (e.g. consecutive self-wake streak
   * accounting). Return `{ action: 'skip' }` to abort delivery (e.g. paused by limit), or
   * `{ action: 'allow', footer?, decided? }` to append a footer line and/or run `CommandHooks.decided`
   * atomically with `input.admitted`.
   */
  beforeTurnFire?: (
    s: Schedule,
    scheduledAt: number,
  ) =>
    | { action: 'allow'; footer?: string; decided?: CommandHooks['decided']; wakeStanding?: WakeStanding }
    | { action: 'skip' }
    | Promise<{ action: 'allow'; footer?: string; decided?: CommandHooks['decided']; wakeStanding?: WakeStanding } | { action: 'skip' }>;
  /** Called if `decided` throws a `self_wake_limit` error inside `Hub.batch`, so the host can trip the circuit breaker cleanly. */
  onTurnSelfWakeLimit?: (s: Schedule, err: unknown) => void;
  /** The wait before a failed firing is tried again: `minMs` (default 10 s), doubled each time, at most `maxMs` (default 15 min). */
  retry?: { minMs?: number; maxMs?: number };
}

/** A firing older than this at start counts as missed (a timer a little late is not). */
const LATE_MS = 60_000;
const RETRY_MIN_MS = 10_000;
const RETRY_MAX_MS = 15 * 60_000;

/** A firing that failed and waits to be tried again (in this process; its marker is kept for the next one). */
interface Retry {
  scheduledAt: number;
  missed: boolean;
  failures: number;
  at: number;
}

export class ScheduleDispatcher {
  readonly registry: ScheduleRegistry;
  private readonly now: () => number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;
  private stopped = true;
  /** Failed firings by schedule id: tried again at `at`, never at once (SC-1). */
  private readonly retries = new Map<string, Retry>();
  /**
   * Schedules a firing that failed for good kept at its time (`keep`, no next time), by id: not fired
   * again in this process while they are still at that time; the next start fires them as missed (SC-2).
   */
  private readonly kept = new Map<string, number>();

  constructor(private readonly o: ScheduleDispatcherOptions) {
    this.registry = o.registry;
    this.now = o.now ?? Date.now;
  }

  /** Redoes firings a crash cut off, handles what was missed while stopped, arms the timer. */
  start(): void {
    this.stopped = false;
    this.retries.clear();
    this.kept.clear();
    this.running = (async () => {
      await restoreEachAsync(
        this.registry.pending(),
        async (p) => {
          if (this.stopped) return;
          const cur = this.registry.get(p.id);
          if (cur?.paused) return;
          await this.fireOnce(p.id, p.scheduledAt, false);
        },
        {
          kind: 'schedule',
          keyOf: (p) => p.id,
          log: (_l, m) => this.o.onError?.(new Error(m), '*'),
        },
      );
      const now = this.now();
      await restoreEachAsync(
        this.registry.due(now - LATE_MS),
        async (s) => {
          if (this.stopped) return;
          if (s.paused) return;
          // A cut-off firing of it that failed again above waits for its retry, or was kept: that one was its firing.
          if (this.retries.has(s.id) || this.isKept(s)) return;
          if (s.missed === 'skip') this.registry.skip(s.id, now);
          else await this.fireOnce(s.id, this.latestMissed(s, now), true);
        },
        {
          kind: 'schedule',
          keyOf: (s) => s.id,
          sessionKeyOf: (s) => s.target?.sessionKey,
          log: (_l, m) => this.o.onError?.(new Error(m), '*'),
        },
      );
    })()
      .catch((e) => this.o.onError?.(e, '*'))
      .finally(() => {
        this.running = undefined;
        this.arm();
      });
  }

  /** No more firings: the timer goes, and a tick under way fires nothing more after the one it is on (`idle` waits for that). */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Resolves when nothing is firing (tests). */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  /** The registry changed (a schedule added or removed): re-arm for the nearest time. */
  changed(): void {
    if (!this.running) this.arm();
  }

  /** Pause a schedule, clearing any pending retries/kept state and re-arming the timer. */
  pause(id: string, reason: TimerPauseReason = 'owner'): Schedule {
    const s = this.registry.pause(id, reason);
    this.retries.delete(id);
    this.kept.delete(id);
    this.changed();
    return s;
  }

  /** Resume a paused schedule and re-arm the timer (throws `ScheduleError('expired')` if no upcoming firing). */
  resume(id: string): Schedule {
    const s = this.registry.resume(id);
    this.retries.delete(id);
    this.kept.delete(id);
    this.changed();
    return s;
  }

  /** Pause all active agent-created self-turn schedules targeting `sessionKey`, clearing retries/kept state. */
  pauseAgentTurnSchedulesForSession(sessionKey: string, reason: TimerPauseReason = 'self_wake_limit'): Schedule[] {
    const paused = this.registry.pauseAgentTurnSchedulesForSession(sessionKey, reason);
    for (const s of paused) {
      this.retries.delete(s.id);
      this.kept.delete(s.id);
    }
    if (paused.length > 0) this.changed();
    return paused;
  }

  /** Fires everything due now, and the failed firings whose wait is over (the timer's job; tests call it with a moved clock). */
  tick(): Promise<void> {
    if (this.running) return this.running;
    this.running = (async () => {
      const now = this.now();
      if (this.retries.size) {
        // A retry whose marker went (its schedule was removed or paused) is not tried again.
        const marked = new Set(this.registry.pending().map((p) => `${p.id}\u0000${p.scheduledAt}`));
        for (const [id, r] of [...this.retries]) {
          if (this.stopped) return;
          const cur = this.registry.get(id);
          if (!marked.has(`${id}\u0000${r.scheduledAt}`) || cur?.paused) this.retries.delete(id);
          else if (r.at <= now) await this.fireOnce(id, r.scheduledAt, r.missed);
        }
      }
      for (const s of this.registry.due(now)) {
        // Stopped meanwhile: what is left fires at the next start.
        if (this.stopped) return;
        if (s.paused) continue;
        if (!this.retries.has(s.id) && !this.isKept(s)) await this.fireOnce(s.id, s.nextAt!, now - s.nextAt! > LATE_MS);
      }
    })()
      .catch((e) => this.o.onError?.(e, '*'))
      .finally(() => {
        this.running = undefined;
        this.arm();
      });
    return this.running;
  }

  private arm(): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    // A kept one replaced or removed since is no longer held back.
    for (const [id, at] of this.kept) if (this.registry.get(id)?.nextAt !== at) this.kept.delete(id);
    // A schedule whose firing failed waits for its retry, not for its (past) time; a kept one, for the next start.
    const times = [this.registry.nearest([...this.retries.keys(), ...this.kept.keys()]), ...[...this.retries.values()].map((r) => r.at)].filter((t): t is number => t !== undefined);
    if (!times.length) return;
    const next = Math.min(...times);
    const delay = Math.max(0, Math.min(next - this.now(), 2 ** 31 - 1));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick();
    }, delay);
    this.timer.unref?.();
  }

  /** A firing of it failed for good in this process and kept it at that time (`keep`): it waits for the next start. */
  private isKept(s: Schedule): boolean {
    return this.kept.get(s.id) === s.nextAt;
  }

  /** The most recent time it should have fired at or before `now` (missed once: only that one). */
  private latestMissed(s: Schedule, now: number): number {
    let at = s.nextAt!;
    for (let i = 0; i < 100_000; i++) {
      const n = this.registry.upcoming(s, at);
      if (n === null || n > now) break;
      at = n;
    }
    return at;
  }

  /**
   * One firing, at most once (SC-1): marked, delivered, then over. Failed for good (`isFinalFiring`):
   * over all the same, recorded (`onFailed`), never tried again; with `keep` and no next time the
   * schedule stays at this time until the next start (`kept`). Failed otherwise (or not recorded):
   * the marker stays and it is tried again with the same id after a growing wait, and at the next start.
   */
  private async fireOnce(id: string, scheduledAt: number, missed: boolean): Promise<void> {
    try {
      const s = this.registry.get(id);
      if (!s) {
        this.registry.end(id, scheduledAt, this.now());
        this.retries.delete(id);
        return;
      }
      if (s.paused) {
        this.retries.delete(id);
        return;
      }
      this.registry.begin(id, scheduledAt);
      let delivered = false;
      try {
        delivered = await this.deliver(s, scheduledAt, missed);
      } catch (e) {
        if (!isFinalFiring(e)) throw e;
        const kept = this.registry.fail(id, scheduledAt, this.now(), (e as Error)?.message ?? String(e), keepsSchedule(e));
        if (kept) this.kept.set(id, scheduledAt);
        this.retries.delete(id);
        try {
          this.o.onFailed?.(s, scheduledAt, e, kept);
        } catch {
          // recording it is best effort: the firing is over either way
        }
        return;
      }
      if (!delivered || this.registry.get(id)?.paused) {
        this.registry.clearPendingFiring(id, scheduledAt);
        this.retries.delete(id);
        return;
      }
      this.registry.end(id, scheduledAt, this.now());
      this.retries.delete(id);
    } catch (e) {
      const failures = (this.retries.get(id)?.failures ?? 0) + 1;
      const wait = Math.min(this.o.retry?.maxMs ?? RETRY_MAX_MS, (this.o.retry?.minMs ?? RETRY_MIN_MS) * 2 ** (failures - 1));
      this.retries.set(id, { scheduledAt, missed, failures, at: this.now() + wait });
      this.o.onError?.(e, id, wait);
    }
  }

  private async deliver(s: Schedule, scheduledAt: number, missed: boolean): Promise<boolean> {
    const inputId = `schedule:${s.id}:${scheduledAt}`;
    const origin: Origin = { kind: 'system', principal: null, evidence: 'none', via: `schedule:${s.id}`, adapter: 'schedule' };
    let text = `[schedule ${s.id}] ${s.text}${s.note ? `\nnote: ${s.note}` : ''}`;
    const channelContext = {
      schedule: s.id,
      scheduledAt: new Date(scheduledAt).toISOString(),
      firedAt: new Date(this.now()).toISOString(),
      ...(missed ? { missed: true } : {}),
      createdBy: s.createdBy,
      ...Object.fromEntries(Object.entries(s.meta ?? {}).map(([k, v]) => [`schedule.${k}`, v])),
    };
    const replyRoute = s.route ?? (s.target ? ((await this.o.replyRoute?.(s.target.sessionKey)) ?? null) : null);
    if (s.action === 'message') {
      const input: InputRecord = { inputId, origin, content: [{ type: 'text', text }], replyRoute, source: { kind: 'timer' }, channelContext };
      if (!this.o.send) throw new FinalFiringError('this host cannot send scheduled messages');
      await this.o.send(s, inputId);
      this.o.onFired?.(s, input, scheduledAt);
      return true;
    }
    if (s.action === 'host') {
      const input: InputRecord = { inputId, origin, content: [{ type: 'text', text }], replyRoute, source: { kind: 'timer' }, channelContext };
      if (!this.o.toHost) throw new FinalFiringError('no host takes scheduled items');
      await this.o.toHost(s, input);
      this.o.onFired?.(s, input, scheduledAt);
      return true;
    }
    let decided: CommandHooks['decided'] | undefined;
    let wakeStanding: WakeStanding | undefined = s.wakeStanding;
    if (this.o.beforeTurnFire) {
      const decision = await this.o.beforeTurnFire(s, scheduledAt);
      if (decision.action === 'skip') return false;
      if (decision.footer) text += `\n${decision.footer}`;
      decided = decision.decided;
      if (decision.wakeStanding !== undefined) wakeStanding = decision.wakeStanding;
    }
    const input: InputRecord = {
      inputId,
      origin,
      content: [{ type: 'text', text }],
      replyRoute,
      source: { kind: 'timer' },
      ...(wakeStanding !== undefined ? { wakeStanding: { ...wakeStanding, scheduleId: s.id } } : {}),
      channelContext,
    };
    const key = s.target!.sessionKey;
    const lane = await this.o.lanes(key);
    await lane.notice(`schedule ${s.id}: ${missed ? 'missed firing, ' : ''}due ${new Date(scheduledAt).toISOString()}`, 'primary');
    let r: CommandResult;
    try {
      r = await lane.command({ type: 'input', sessionKey: key, input, mode: 'queue' }, decided ? { decided } : undefined);
    } catch (err) {
      if (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'self_wake_limit') {
        this.o.onTurnSelfWakeLimit?.(s, err);
        return false;
      }
      throw err;
    }
    // A redo the session already has (the earlier process admitted it, then died) answers
    // disposition "duplicate": it was delivered once, which is all that is wanted (SC-1).
    if (!r.ok) throw new Error(`schedule ${s.id} not queued: ${r.reason}`);
    this.o.onFired?.(s, input, scheduledAt);
    return true;
  }
}
