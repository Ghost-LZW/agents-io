import { CommandModelSource, type ModelResolution } from '@agents-io/protocol';
import type { ExecLog } from './bindings.js';
import type { ExecutorConfig } from './config.js';

/*
 * This machine's model resolver (docs/design/session-placement §2.3, executor feature `models`;
 * INVARIANTS PL-2, PL-8): the `models` section's commands, run here, in the environment the
 * harness would get. Running them and checking what they print is the one implementation in
 * `@agents-io/protocol` (`model-runner.ts`, shared with the daemon's own `models` section); this
 * file binds it to the executor's config. A resolution is kept per binding by the caller, never on
 * disk.
 */

export { hasProcessSettings, runModelCommand } from '@agents-io/protocol';

/** A name resolved for one instance (SECRET: `settings.env` values). */
export type Resolution = ModelResolution;

export class ModelSource extends CommandModelSource {
  constructor(cfg: ExecutorConfig, log: ExecLog, procEnv: Readonly<Record<string, string | undefined>> = process.env) {
    super(() => cfg.models, log, procEnv, { configure: 'aio exec models set' });
  }
}
