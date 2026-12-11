import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { CommandModelSource, fileModels, type ModelResolution, type ModelSourceSection } from '@agents-io/protocol';
import type { ExecLog } from './bindings.js';
import { readConfigFile, type ExecutorConfig } from './config.js';
import { defaultConfigPath } from './paths.js';

/*
 * This machine's model resolver (docs/design/session-placement §2.3, executor feature `models`;
 * INVARIANTS PL-2, PL-8): the `models` section's commands, run here, in the environment the
 * harness would get. Running them and checking what they print is the one implementation in
 * `@agents-io/protocol` (`model-runner.ts`, shared with the daemon's own `models` section); this
 * file binds it to the executor's config. A resolution is kept per binding by the caller, never on
 * disk. The section is read again from the config file when the file changes (`liveModels`), so
 * `aio exec models set` and `clear` apply to a running executor without a restart. An executor whose
 * config is another file and names no resolver (the one `aio serve` starts for its own machine, one
 * run with `--config`) uses this machine's: the one `aio exec models set` keeps in the default config
 * (`defaultConfigPath`). One resolver per machine, whoever runs its executor.
 */

export { hasProcessSettings, runModelCommand } from '@agents-io/protocol';

/** A name resolved for one instance (SECRET: `settings.env` values). */
export type Resolution = ModelResolution;

/** How often the config file's time is looked at, at most. */
export const MODELS_RECHECK_MS = 1000;

/**
 * The `models` section as the config file says it now: `cfg.models`, read again from `cfg.path`
 * when the file's modification time changes (looked at once a second at most), and kept in
 * `cfg.models`. A file that cannot be read, or no longer passes the config's checks, keeps the
 * section it had (said once per change); a config with no file (a test's) is `cfg.models` as set.
 */
export function liveModels(cfg: Pick<ExecutorConfig, 'path' | 'models'>, log: ExecLog, now: () => number = Date.now): () => ModelSourceSection | undefined {
  const mtime = (): number | undefined => {
    try {
      return statSync(cfg.path).mtimeMs;
    } catch {
      return undefined;
    }
  };
  let seen = mtime();
  let lookedAt = now();
  return () => {
    const t = now();
    if (t - lookedAt < MODELS_RECHECK_MS) return cfg.models;
    lookedAt = t;
    const m = mtime();
    if (m === undefined || m === seen) return cfg.models;
    seen = m;
    try {
      const next = readConfigFile(cfg.path).models;
      if (JSON.stringify(next) !== JSON.stringify(cfg.models)) log('info', next ? 'the model resolver was set in the config; it is used from now on' : 'the model resolver was removed from the config');
      cfg.models = next;
    } catch (e) {
      log('warn', `the config changed but does not read (${e instanceof Error ? e.message : String(e)}); the model resolver stays as it was`);
    }
    return cfg.models;
  };
}

/**
 * The section the executor uses: its config's (`liveModels`), else, when its config is not the
 * machine's default one, the machine's (`machinePath`, followed the same way).
 */
export function executorModels(cfg: Pick<ExecutorConfig, 'path' | 'models'>, log: ExecLog, machinePath: string = defaultConfigPath(), now: () => number = Date.now): () => ModelSourceSection | undefined {
  const own = liveModels(cfg, log, now);
  const machine = cfg.path && resolve(cfg.path) !== resolve(machinePath) ? fileModels(machinePath, log, now) : undefined;
  return () => own() ?? machine?.();
}

export class ModelSource extends CommandModelSource {
  constructor(cfg: ExecutorConfig, log: ExecLog, procEnv: Readonly<Record<string, string | undefined>> = process.env) {
    super(executorModels(cfg, log, defaultConfigPath(procEnv)), log, procEnv, { configure: 'aio exec models set' });
  }
}
