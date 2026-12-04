import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';

export interface HerdrFallbackConfig {
  /** Path or command name of the `herdr` CLI binary (default `'herdr'`). */
  herdrPath?: string;
  /** Submission subcommand: `'agent_prompt'` (`herdr agent prompt`) or `'pane_run'` (`herdr pane run`). Default `'agent_prompt'`. */
  mode?: 'agent_prompt' | 'pane_run';
  /** Command timeout in ms. Default 15000. */
  timeoutMs?: number;
  /** Optional environment overrides for `herdr`. */
  env?: NodeJS.ProcessEnv;
}

export interface HerdrFallbackDeps {
  execHerdr?: (args: {
    herdrPath: string;
    cliArgs: string[];
    timeoutMs: number;
    env?: NodeJS.ProcessEnv;
  }) => Promise<{ stdout: string; stderr: string }>;
}

function defaultExecHerdr(args: {
  herdrPath: string;
  cliArgs: string[];
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
}): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      args.herdrPath,
      args.cliArgs,
      { timeout: args.timeoutMs, env: args.env ?? process.env, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr.trim() || stdout.trim() || err.message));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

/** Fallback delivery channel through `herdr` when native channels are disabled, unsupported, or unreachable. */
export class HerdrFallbackChannel {
  private readonly herdrPath: string;
  private readonly mode: 'agent_prompt' | 'pane_run';
  private readonly timeoutMs: number;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly execFn: NonNullable<HerdrFallbackDeps['execHerdr']>;

  constructor(cfg: HerdrFallbackConfig = {}, deps: HerdrFallbackDeps = {}) {
    this.herdrPath = cfg.herdrPath ?? 'herdr';
    this.mode = cfg.mode ?? 'agent_prompt';
    this.timeoutMs = cfg.timeoutMs ?? 15_000;
    this.env = cfg.env;
    this.execFn = deps.execHerdr ?? defaultExecHerdr;
  }

  async deliver(args: { target: string; stampedText: string }): Promise<{ ok: boolean; receiptId?: string; error?: string }> {
    const cliArgs =
      this.mode === 'pane_run'
        ? ['pane', 'run', args.target, args.stampedText]
        : ['agent', 'prompt', args.target, args.stampedText];
    try {
      await this.execFn({
        herdrPath: this.herdrPath,
        cliArgs,
        timeoutMs: this.timeoutMs,
        env: this.env,
      });
      return { ok: true, receiptId: `herdr:${randomUUID()}` };
    } catch (err) {
      return { ok: false, error: `herdr_fallback_failed: ${(err as Error).message}` };
    }
  }
}
