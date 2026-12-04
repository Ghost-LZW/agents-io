import { existsSync } from 'node:fs';
import { ensurePrivateDir } from '@agents-io/protocol';
import { HostRuntime, type ExecLog } from './bindings.js';
import { loadConfig } from './config.js';
import { readToken } from './join.js';
import { Journal } from './journal.js';
import { Dialer, type DialerOptions } from './link.js';
import { acquireLock } from './lock.js';
import { journalDir, tokenPath } from './paths.js';

/*
 * `aio-exec run`: one link and one journal per host in the config (phase 2 serves one host; the
 * state is laid out per `hostId` so it can serve several). At start, before any link, the turns an
 * earlier process left open are settled `ambiguous executor_restarted` (§7.2).
 */

export interface RunOptions {
  stateDir: string;
  configPath: string;
  log: ExecLog;
  /** Tests: shorter timers and deadlines. */
  timers?: DialerOptions['timers'];
  adapterDeadlineMs?: { open: number; other: number };
}

export interface RunningExecutor {
  runtimes: Map<string, HostRuntime>;
  dialers: Map<string, Dialer>;
  stop(): Promise<void>;
}

export async function runExecutor(o: RunOptions): Promise<RunningExecutor> {
  ensurePrivateDir(o.stateDir, 'state directory');
  const release = acquireLock(o.stateDir);
  const runtimes = new Map<string, HostRuntime>();
  const dialers = new Map<string, Dialer>();
  try {
    const config = await loadConfig(o.configPath);
    for (const [hostId, { url }] of Object.entries(config.hosts)) {
      if (!existsSync(tokenPath(o.stateDir, hostId))) {
        o.log('error', `no token for host ${hostId}: join it with an invite link (\`aio exec join <link>\`)`);
        continue;
      }
      // Read at every dial: a `join` with a new link while this runs takes effect at the next connection.
      const token = () => readToken(o.stateDir, hostId);
      const journal = Journal.open(journalDir(o.stateDir, hostId));
      const runtime = new HostRuntime({ hostId, journal, config, log: o.log, ...(o.adapterDeadlineMs ? { adapterDeadlineMs: o.adapterDeadlineMs } : {}) });
      runtime.settleOrphans();
      const dialer = new Dialer({ url, token, runtime, log: o.log, ...(o.timers ? { timers: o.timers } : {}) });
      runtimes.set(hostId, runtime);
      dialers.set(hostId, dialer);
    }
    if (!dialers.size) throw new Error('no host to serve: join one with an invite link (`aio exec join <link>`)');
  } catch (e) {
    for (const r of runtimes.values()) r.journal.close();
    release();
    throw e;
  }
  for (const d of dialers.values()) d.start();
  let stopping: Promise<void> | undefined;
  return {
    runtimes,
    dialers,
    stop: () =>
      (stopping ??= (async () => {
        await Promise.all([...dialers.values()].map((d) => d.stop()));
        await Promise.all([...runtimes.values()].map((r) => r.stop()));
        for (const r of runtimes.values()) r.journal.close();
        release();
      })()),
  };
}
