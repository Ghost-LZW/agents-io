import type { TabRecord } from '../journal.js';
import type { PaneHerdr, PaneServer } from './herdr.js';
import { isLauncherCommand } from './launch.js';

/*
 * Closing what agents-io opened (docs/design/session-placement §5.7, PL-9 as amended): the own
 * check, the clean end of the process it launched, and the pane close.
 *
 * "Its own" is proven only by the executor's journal: the tab's `tab.done` (server, tab id, terminal
 * id; a record without a tab id or a terminal id is never closed) and that start's `launch` (the
 * pid, which is the tab's shell `exec`ed into the launcher and then the harness, and its start
 * time). Before every signal and every herdr write the check runs again on a fresh `pane list`:
 *
 *   - `live`: the journaled pid is alive (not a zombie), has the journaled start time (a launch
 *     without one is never ours), runs the harness or agents-io's launcher (never a shell: an `exec`
 *     that failed leaves the shell at its prompt, which a person may use), and is the root process
 *     (`shell_pid`) of the pane herdr lists under the journaled terminal id, or, when herdr
 *     renumbered, of the pane it lists under another terminal id (the caller journals `tab.moved`);
 *   - `exited`: no live process of ours, and herdr says explicitly that the pane under the journaled
 *     terminal id exited, on the same server identity as when the tab opened (a herdr restart may
 *     have renumbered: then the terminal id may name a person's pane); herdr not saying so, or no
 *     identity to compare, is not `exited`;
 *   - `gone`: no live process of ours and herdr lists no pane under that terminal id: nothing to do;
 *   - `no` (with why): anything else, e.g. a shell or another process at the root of that pane;
 *   - `unknown`: herdr did not answer (never taken for "no process").
 *
 * Only `pane close <pane>` is ever sent (herdr closes a tab with its last pane), with the pane id
 * from the same `pane list` the check read, one close at a time per herdr server.
 *
 * A session's agent in a terminal agents-io did not open (decision 68: a person's pane a binding
 * follows, a terminal it adopted) is ended the same way, under the same check of its process
 * (`liveOurs`: alive, the same start time, running the session's harness); that terminal is a
 * `held` target, with no tab id, so the own check never takes it for agents-io's and no pane of it
 * is closed by that step: the person's shell holds it again. A retire or an archive (decision 85:
 * the owner's sessions are one kind) then closes that terminal too when nothing else is in it
 * (`closeHeldPane`): its tab holds no other pane, and its shell, back at its prompt, runs nothing.
 */

export interface CloseDeps {
  herdr: PaneHerdr;
  /** Whether the pid is there and not a zombie (asynchronous: `ps` never holds the event loop). */
  alive(pid: number): boolean | Promise<boolean>;
  /** `ps` of the pid: its start time (epoch seconds) and command line (asynchronous, as `alive`). */
  proc(pid: number): ProcStat | undefined | Promise<ProcStat | undefined>;
  /**
   * Whether `command` (the process `pid` with start `startSec`) runs what the session runs in `t`:
   * its harness, or (in a tab agents-io opened) its launcher.
   */
  launched(t: CloseTarget, pid: number, command: string, startSec: number): boolean | Promise<boolean>;
  kill(pid: number, sig: 'SIGTERM' | 'SIGKILL'): void;
  /**
   * The live children of a pid (a person's shell once its agent ended: `closeHeldPane`); undefined
   * when it cannot say. Absent: a person's terminal is never closed (nothing proves it empty).
   */
  children?(pid: number): Promise<number[] | undefined>;
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string) => void;
}

/**
 * What a close acts on: a tab this executor opened (a journal `TabRecord`), or, `held`, the terminal
 * a session's agent runs in that it did not open (a person's): its pid and start time, its herdr
 * pane when it runs in one (`server` and `pane` empty when not), never a tab id.
 */
export type CloseTarget = TabRecord & { held?: true };

export interface ProcStat {
  startSec: number;
  command: string;
}

export type Own =
  | { ours: 'live'; server: PaneServer; pane: string; terminal: string; moved: boolean }
  | { ours: 'exited'; server: PaneServer; pane: string }
  | { ours: 'gone' }
  | { ours: 'no'; why: string; pane?: string }
  | { ours: 'unknown'; why: string };

/** The session's process: alive with its journaled start time and running its harness (or agents-io's launcher in its own tab; never a shell). */
export async function liveOurs(d: CloseDeps, t: CloseTarget): Promise<boolean> {
  if (t.pid === undefined || t.start === undefined || !(await d.alive(t.pid))) return false;
  const stat = await d.proc(t.pid);
  if (!stat || Math.abs(stat.startSec - t.start) > 1) return false;
  return d.launched(t, t.pid, stat.command, stat.startSec);
}

/** The journaled process is agents-io's launcher (`pane-launch`, before its `exec`): no agent runs there yet. */
export async function launcherRuns(d: CloseDeps, t: TabRecord): Promise<boolean> {
  return t.pid !== undefined && isLauncherCommand((await d.proc(t.pid))?.command ?? '');
}

/** The own check (above), on a fresh `pane list`. */
export async function ownCheck(d: CloseDeps, t: TabRecord): Promise<Own> {
  if (!t.tab || !t.terminal) return { ours: 'no', why: 'its tab id or terminal id was never known' };
  const c = await d.herdr.check(t.server);
  if (!c.ok) return { ours: 'unknown', why: c.message };
  const server = c.server;
  const panes = await d.herdr.panes(server);
  if (!panes) return { ours: 'unknown', why: 'herdr did not answer pane list' };
  const live = await liveOurs(d, t);
  const listed = panes.find((p) => p.terminal === t.terminal);
  if (listed) {
    const info = await d.herdr.processInfo(server, listed.pane);
    if (!info) return { ours: 'unknown', why: 'herdr did not answer pane process-info' };
    if (live && info.shellPid === t.pid) return { ours: 'live', server, pane: listed.pane, terminal: t.terminal, moved: listed.pane !== t.pane };
    if (!live && listed.exited === true && t.serverId !== undefined && server.id === t.serverId) return { ours: 'exited', server, pane: listed.pane };
    const why = live
      ? 'its terminal id names a pane that runs another process now (herdr restarted and renumbered)'
      : listed.exited === true
        ? 'herdr cannot tell it is the same server that opened it (it may have restarted and renumbered)'
        : info.shellPid !== undefined && info.shellPid === t.pid
          ? 'its process is not what agents-io launched any more'
          : 'a shell or a process agents-io did not start runs there';
    return { ours: 'no', why, pane: listed.pane };
  }
  if (!live) return { ours: 'gone' };
  // Alive, and not under its terminal id: herdr renumbered (a restart that kept the process). Found by its process only.
  for (const p of panes) {
    if (!p.terminal) continue;
    const info = await d.herdr.processInfo(server, p.pane);
    if (info?.shellPid === t.pid) return { ours: 'live', server, pane: p.pane, terminal: p.terminal, moved: true };
  }
  return { ours: 'no', why: 'the agent runs, but herdr lists it in no pane' };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * End the session's process (§5.7 step 4): SIGTERM to the journaled pid while it is still ours (`sig`
 * journals each signal first, fsynced), then wait while it lives, up to `waitMs`. `force`: SIGKILL
 * only once `quiet` (its transcript has not grown for 2 s, read from the file itself whether or not
 * a session follows it) said so within 10 s, under the same check, then up to 2 s; a transcript
 * still growing after that gets no SIGKILL (`alive`: PL-9). `gone` it ended, `alive` it did not
 * (yet), `unproven` the check failed before a signal.
 */
export async function endProcess(d: CloseDeps, t: CloseTarget, o: { waitMs: number; pollMs?: number; force?: boolean; quiet: () => boolean; quietMs?: number; sig(sig: 'SIGTERM' | 'SIGKILL'): void }): Promise<'gone' | 'alive' | 'unproven'> {
  const pid = t.pid!;
  const poll = o.pollMs ?? 250;
  if (!(await liveOurs(d, t))) return (await d.alive(pid)) ? 'unproven' : 'gone';
  o.sig('SIGTERM');
  try {
    d.kill(pid, 'SIGTERM');
  } catch {}
  const wait = async (ms: number) => {
    const until = Date.now() + ms;
    while ((await d.alive(pid)) && Date.now() < until) await sleep(poll);
    return !(await d.alive(pid));
  };
  if (await wait(o.waitMs)) return 'gone';
  if (!o.force) return 'alive';
  // Never mid-write: SIGKILL only once its transcript stopped growing (bounded), and only while it is still ours.
  const until = Date.now() + (o.quietMs ?? 10_000);
  let quiet = o.quiet();
  while (!quiet && (await d.alive(pid)) && Date.now() < until) {
    await sleep(poll);
    quiet = o.quiet();
  }
  if (!(await d.alive(pid))) return 'gone';
  if (!quiet) return 'alive';
  if (!(await liveOurs(d, t))) return (await d.alive(pid)) ? 'unproven' : 'gone';
  o.sig('SIGKILL');
  try {
    d.kill(pid, 'SIGKILL');
  } catch {}
  return (await wait(2000)) ? 'gone' : 'alive';
}

/**
 * Close the pane of a tab whose process ended (§5.7 step 5), under `serial` for its server: the own
 * check again; `gone` is done without asking; only an `exited` pane is closed (`pane close <id>`),
 * then listed again: gone is `closed`, still there `failed`.
 */
export async function closePane(d: CloseDeps, t: TabRecord): Promise<{ result: 'closed' | 'gone' | 'kept' | 'failed'; pane?: string; why?: string }> {
  return d.herdr.serial(t.server, async () => {
    const own = await ownCheck(d, t);
    if (own.ours === 'gone') return { result: 'gone' };
    if (own.ours === 'unknown') return { result: 'failed', why: own.why };
    if (own.ours === 'live') return { result: 'kept', pane: own.pane, why: 'the agent still runs there' };
    if (own.ours === 'no') return { result: 'kept', ...(own.pane ? { pane: own.pane } : {}), why: own.why };
    const answered = await d.herdr.paneClose(own.server, own.pane);
    const again = await d.herdr.panes(own.server);
    if (again && !again.some((p) => p.terminal === t.terminal)) return { result: 'closed', pane: own.pane };
    return { result: 'failed', pane: own.pane, why: answered ? 'herdr still lists the pane' : 'herdr refused pane close' };
  });
}

/** Signal 0 and `ps` state: a zombie (`Z`) has ended (herdr reaps it later). `ps` runs only for a pid signal 0 finds. */
export function aliveNotZombie(alive: (pid: number) => boolean, state: (pid: number) => string | undefined | Promise<string | undefined>): (pid: number) => Promise<boolean> {
  return async (pid) => alive(pid) && !((await state(pid)) ?? '').startsWith('Z');
}

/**
 * A retire's or an archive's second step for a terminal agents-io did not open (decision 85), once
 * its agent ended: close that pane, and with it its tab, only when nothing else is in it, on a fresh
 * `pane list` under `serial`. Closed: herdr lists the pane no more (it went with the agent, or `pane
 * close` closed it). Kept (with why): herdr lists another pane in the same tab, or cannot say which
 * tab; the pane's root process is not a shell at its prompt (the agent still runs, another program
 * is in the foreground, a job runs under the shell, or which processes run there cannot be read).
 * The pane is found by its terminal id (by its pane id only when none was journaled); never by
 * anything else.
 */
export async function closeHeldPane(d: CloseDeps, t: CloseTarget): Promise<{ result: 'closed' | 'kept' | 'failed'; pane?: string; why?: string }> {
  if (!t.held || !t.pane) return { result: 'kept', why: 'it runs in no herdr pane' };
  return d.herdr.serial(t.server, async () => {
    const c = await d.herdr.check(t.server);
    if (!c.ok) return { result: 'failed', why: c.message };
    const panes = await d.herdr.panes(c.server);
    if (!panes) return { result: 'failed', why: 'herdr did not answer pane list' };
    const listed = t.terminal ? panes.find((p) => p.terminal === t.terminal) : panes.find((p) => p.pane === t.pane);
    if (!listed) return { result: 'closed', pane: t.pane };
    const kept = (why: string) => ({ result: 'kept' as const, pane: listed.pane, why });
    if (!listed.tab) return kept('herdr does not say which tab it is in');
    if (panes.some((p) => p.tab === listed.tab && p.pane !== listed.pane)) return kept('its tab holds other panes');
    if (!listed.exited) {
      if (t.pid !== undefined && (await d.alive(t.pid))) return kept('the agent still runs there');
      const info = await d.herdr.processInfo(c.server, listed.pane);
      if (!info || info.shellPid === undefined) return kept('herdr does not say what runs there');
      const shell = info.shellPid;
      if (info.foregroundGroup !== undefined && info.foregroundGroup !== shell) return kept('another program runs in its foreground');
      if (info.foregroundPids.some((p) => p !== shell)) return kept('another program runs in its foreground');
      if (!d.children) return kept('what runs under its shell cannot be read here');
      const kids = await d.children(shell);
      if (!kids) return kept('what runs under its shell cannot be read');
      if (kids.length) return kept(`its shell still runs ${kids.length === 1 ? 'a process' : `${kids.length} processes`}`);
    }
    const answered = await d.herdr.paneClose(c.server, listed.pane);
    const again = await d.herdr.panes(c.server);
    if (again && !again.some((p) => (t.terminal ? p.terminal === t.terminal : p.pane === listed.pane))) return { result: 'closed', pane: listed.pane };
    return { result: 'failed', pane: listed.pane, why: answered ? 'herdr still lists the pane' : 'herdr refused pane close' };
  });
}
