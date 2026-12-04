import { existsSync } from 'node:fs';
import { ensurePrivateDir } from '@agents-io/protocol';
import { HostRuntime, type ExecLog } from './bindings.js';
import { loadConfig } from './config.js';
import { readToken } from './join.js';
import { Journal } from './journal.js';
import { Dialer, type DialerOptions } from './link.js';
import { acquireLock } from './lock.js';
import { addObserveInstances } from './observe/instances.js';
import type { Observer } from './observe/observer.js';
import type { ObservePace } from './observe/session.js';
import { journalDir, tokenPath } from './paths.js';

/*
 * `aio-exec run`: one link and one journal per host in the config (phase 2 serves one host; the
 * state is laid out per `hostId` so it can serve several). At start, before any link, the turns an
 * earlier process left open are settled `ambiguous executor_restarted` (§7.2).
 *
 * With observing on (the config's `observe`, on by default where Claude Code is installed), one
 * `Observer` lists the terminal agents a person started here every 4 s for every host, its observe
 * instances join the config's, and the observe bindings an earlier process had are reopened from
 * their last cursor (docs/design/observe-only §2.2, §4.6).
 */

export interface RunOptions {
  stateDir: string;
  configPath: string;
  log: ExecLog;
  /** Tests: shorter timers and deadlines. */
  timers?: DialerOptions['timers'];
  adapterDeadlineMs?: { open: number; other: number };
  /** Tests: the observer's `ps`, its scan and the sessions' pace (the e2e's `AIO_EXEC_OBSERVE_PS`). */
  observe?: { ps?: () => string; scanMs?: number; pace?: Partial<ObservePace> };
}

export interface RunningExecutor {
  runtimes: Map<string, HostRuntime>;
  dialers: Map<string, Dialer>;
  observer?: Observer;
  stop(): Promise<void>;
}

export async function runExecutor(o: RunOptions): Promise<RunningExecutor> {
  ensurePrivateDir(o.stateDir, 'state directory');
  const release = acquireLock(o.stateDir);
  const runtimes = new Map<string, HostRuntime>();
  const dialers = new Map<string, Dialer>();
  let observer: Observer | undefined;
  try {
    const config = await loadConfig(o.configPath);
    for (const w of config.warnings ?? []) o.log('warn', w);
    // The sessions agents-io drives here itself are never listed as terminal agents (§3.5).
    const driven = function* () {
      for (const r of runtimes.values())
        for (const b of r.journal.bindings.values()) {
          const inst = config.instances.get(b.harness);
          if (inst && inst.mode !== 'observe' && b.nativeId !== undefined) yield `${inst.kind}:${b.nativeId}`;
        }
    };
    observer = addObserveInstances(config, { excluded: driven, log: o.log, ...(o.observe?.ps ? { ps: o.observe.ps } : {}), ...(o.observe?.scanMs !== undefined ? { scanMs: o.observe.scanMs } : {}), ...(o.observe?.pace ? { pace: o.observe.pace } : {}) });
    for (const [hostId, { url }] of Object.entries(config.hosts)) {
      if (!existsSync(tokenPath(o.stateDir, hostId))) {
        o.log('error', `no token for host ${hostId}: join it with an invite link (\`aio exec join <link>\`)`);
        continue;
      }
      // Read at every dial: a `join` with a new link while this runs takes effect at the next connection.
      const token = () => readToken(o.stateDir, hostId);
      const journal = Journal.open(journalDir(o.stateDir, hostId));
      const runtime = new HostRuntime({ hostId, journal, config, log: o.log, ...(o.adapterDeadlineMs ? { adapterDeadlineMs: o.adapterDeadlineMs } : {}), ...(observer ? { observer } : {}) });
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
  if (observer) {
    await observer.scan();
    observer.start();
    // Read-only sessions get no command that would rebuild them: they are reopened now, from their last cursor.
    for (const r of runtimes.values()) await r.reopenObserved().catch((e: unknown) => o.log('error', `reopening observed sessions: ${e instanceof Error ? e.message : String(e)}`));
  }
  for (const d of dialers.values()) d.start();
  let stopping: Promise<void> | undefined;
  return {
    runtimes,
    dialers,
    ...(observer ? { observer } : {}),
    stop: () =>
      (stopping ??= (async () => {
        observer?.stop();
        await Promise.all([...dialers.values()].map((d) => d.stop()));
        await Promise.all([...runtimes.values()].map((r) => r.stop()));
        for (const r of runtimes.values()) r.journal.close();
        release();
      })()),
  };
}
