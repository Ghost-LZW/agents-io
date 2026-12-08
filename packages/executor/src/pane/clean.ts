import { existsSync, readdirSync } from 'node:fs';
import { harnessOf, procStartOf, procStat, procState } from '../observe/discover.js';
import { Journal, type TabRecord } from '../journal.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { aliveNotZombie, closePane, ownCheck, type CloseDeps } from './close.js';
import { PaneHerdr } from './herdr.js';
import { alive as pidAlive } from './session.js';

/*
 * `aio exec panes clean [--dry-run]` (docs/design/session-placement §5.7), with no executor running
 * here: under this state directory's lock (only this executor's journals, never another's), the
 * tabs its journals say it opened, each with the own check; only those without a live agent of
 * agents-io's (herdr says the pane exited, on the same server identity) are closed (`close`,
 * `pane close <id>`, `close.done`); a live agent is left to its session's close on the host (`aio
 * close`, `aio panes clean`), anything not provably its own is kept and said why; a tab herdr no
 * longer lists is forgotten (`tab.gone`). `--dry-run` lists and writes nothing (`Journal.read`: not
 * even a torn last record is cut). Its closes are no session's: a restart that finds one unfinished
 * says nothing to the session.
 */

export interface CleanLine {
  host: string;
  where: string;
  label?: string;
  state: 'closed' | 'would close' | 'kept';
  why?: string;
}

export interface CleanOptions {
  stateDir: string;
  hosts: string[];
  herdr: PaneHerdr;
  /** Where Claude Code keeps its registry files (a harness is known by its own file with the same start). */
  claudeConfigDirs?: string[];
  /** Explicit instance executable paths from config (so custom binaries match launched processes). */
  executables?: readonly string[];
  dryRun: boolean;
  /** Tests: as `CloseDeps`. */
  deps?: Partial<CloseDeps>;
}

const where = (t: TabRecord, pane = t.pane) => `herdr ${t.server !== 'default' ? `${t.server} ` : ''}${pane}`;

export async function cleanPanes(o: CleanOptions): Promise<CleanLine[]> {
  const deps: CloseDeps = {
    herdr: o.herdr,
    alive: aliveNotZombie(pidAlive, procState),
    proc: procStat,
    launched: (_t, pid, command, startSec) => {
      if (/(^|\s)pane-launch(\s|$)/.test(command) || harnessOf(command) !== undefined) return true;
      if (o.executables?.some((exe) => command === exe || command.startsWith(`${exe} `))) return true;
      for (const dir of o.claudeConfigDirs ?? []) {
        try {
          const reg = JSON.parse(readFileSync(join(dir, 'sessions', `${pid}.json`), 'utf8')) as Record<string, unknown>;
          const s = procStartOf(reg.procStart);
          if (s !== undefined && Math.abs(s - startSec) <= 1) return true;
        } catch {}
      }
      return false;
    },
    kill: () => {
      throw new Error('aio exec panes clean signals nothing');
    },
    ...o.deps,
  };
  const out: CleanLine[] = [];
  for (const host of o.hosts) {
    const dir = join(o.stateDir, 'hosts', host, 'journal');
    if (!existsSync(dir) || !readdirSync(dir).length) continue;
    // A dry run reads the journal only: nothing is cut, created or appended.
    const j = o.dryRun ? Journal.read(dir) : Journal.open(dir);
    try {
      for (const t of [...j.tabs.values()]) {
        const own = await o.herdr.serial(t.server, () => ownCheck(deps, t));
        if (own.ours === 'gone') {
          // herdr removed it by itself and nothing of ours runs: forgotten, never asked about again.
          if (!o.dryRun) j.append({ k: 'tab.gone', bid: t.bid, cid: t.cid });
          continue;
        }
        const base = { host, ...(t.label !== undefined ? { label: t.label } : {}) };
        if (own.ours === 'live') {
          out.push({ ...base, where: where(t, own.pane), state: 'kept', why: 'an agent agents-io started runs there: close its session on the host (aio close, aio panes clean)' });
          continue;
        }
        if (own.ours !== 'exited') {
          out.push({ ...base, where: where(t, own.ours === 'no' ? own.pane : undefined), state: 'kept', why: own.why });
          continue;
        }
        if (o.dryRun) {
          out.push({ ...base, where: where(t, own.pane), state: 'would close' });
          continue;
        }
        const cid = `clean:${t.cid}:${Date.now()}`;
        j.append({ k: 'close', bid: t.bid, cid, tab: t.cid, why: 'clean', by: 'aio exec panes clean' }, true);
        const r = await closePane(deps, t);
        j.append({ k: 'close.done', bid: t.bid, cid, result: r.result, ...(r.result === 'failed' ? { step: 'tab' as const } : {}), ...(r.why !== undefined ? { why: r.why } : {}) }, true);
        out.push({ ...base, where: where(t, r.pane), state: r.result === 'closed' || r.result === 'gone' ? 'closed' : 'kept', ...(r.why !== undefined ? { why: r.why } : {}) });
      }
    } finally {
      j.close();
    }
  }
  return out;
}
