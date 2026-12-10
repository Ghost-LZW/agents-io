import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  collectSkillInputsFromModules,
  EXEC_AGENT_TOOLS_LIMITS,
  installSkill,
  type ExecAgentTools,
  type SkillOpOptions,
} from '@agents-io/protocol';
import { ensureKeeperAioLink } from './aio-link.js';
import type { ExecLog } from './bindings.js';
import { loadExecutorHarnessModules } from './config.js';
import { defaultConfigPath } from './paths.js';
import { readLoginShellPath } from './shell-path.js';

/*
 * What the executor keeps for the agents on its machine, so that no person, persona or SSH session
 * has to: at each start (an update starts the new version, a config change hands over to a new
 * process) it installs the aio skill where the agents of its harnesses read skills (`aio skill
 * install`, never over an edited or foreign file, refusing unsafe directories), and under `aio exec
 * keep` makes sure `aio` runs the current slot (`ensureKeeperAioLink`). The outcome goes to the host
 * in `hello.agentTools` and to the log.
 */

function readOptionalExecutorHarnesses(configPath: string): unknown {
  try {
    if (!existsSync(configPath)) return undefined;
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return (parsed as { harnesses?: unknown }).harnesses;
    }
  } catch {
    // Missing or unreadable config never blocks `aio skill`.
  }
  return undefined;
}

/** Where `aio skill` puts the skill on this machine: the shared directories and each configured harness's own. */
export async function collectExecutorSkillOptions(
  opts: { configPath?: string; env?: NodeJS.ProcessEnv; dir?: string } = {},
): Promise<SkillOpOptions> {
  const env = opts.env ?? process.env;
  const configPath = opts.configPath ?? defaultConfigPath(env);
  const harnesses = readOptionalExecutorHarnesses(configPath);
  const modules = await loadExecutorHarnessModules();
  const { specs, instanceDirs } = collectSkillInputsFromModules({
    modules,
    harnesses,
    configBaseDir: dirname(configPath),
    env,
  });
  return {
    specs,
    instanceDirs,
    ...(opts.dir !== undefined ? { extraDirs: [opts.dir] } : {}),
    env,
  };
}

export interface KeepAgentToolsOptions {
  stateDir: string;
  configPath: string;
  env?: NodeJS.ProcessEnv;
  /** Under `aio exec keep`: its slots, which `aio` runs the current one of. Absent: `aio` is left alone. */
  slotsDir?: string;
  log?: ExecLog;
  /** Tests: the login shell's PATH (default: read from the login shell, `readLoginShellPath`). */
  readLoginPath?: () => Promise<string | undefined>;
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Install the aio skill and, under the keeper, keep `aio`; never throws: a failure is in the report. */
export async function keepAgentTools(o: KeepAgentToolsOptions): Promise<ExecAgentTools> {
  const env = o.env ?? process.env;
  const L = EXEC_AGENT_TOOLS_LIMITS;
  const report: ExecAgentTools = { at: Date.now(), skill: { targets: [] } };

  try {
    const { targets } = installSkill(await collectExecutorSkillOptions({ configPath: o.configPath, env }));
    report.skill.targets = targets.slice(0, L.maxTargets).map((t) => ({
      path: cut(t.path, L.pathChars),
      state: t.state,
      ...(t.note !== undefined ? { note: cut(t.note, L.textChars) } : {}),
    }));
  } catch (e) {
    report.skill.error = cut(messageOf(e), L.textChars);
  }

  if (o.slotsDir !== undefined) {
    try {
      // The agents run with the service's PATH (driven) and the login shell's (opened by hand).
      const loginPath = await readLoginShellPath({ env, ...(o.readLoginPath ? { readLoginPath: o.readLoginPath } : {}) }).catch(() => undefined);
      const r = ensureKeeperAioLink({
        slotsDir: o.slotsDir,
        stateDir: o.stateDir,
        env,
        paths: loginPath ? [env.PATH, loginPath] : [env.PATH],
      });
      report.aio = { action: r.action, form: r.form, path: cut(r.linkPath, L.pathChars), message: cut(r.message, L.textChars) };
    } catch (e) {
      report.aio = { action: 'failed', message: cut(messageOf(e), L.textChars) };
    }
  }

  if (o.log) {
    const t = report.skill.targets;
    const refused = t.filter((x) => x.state === 'modified' || x.state === 'unsafe');
    const done = t.filter((x) => x.state !== 'modified' && x.state !== 'unsafe').map((x) => `${x.state} ${x.path}`);
    if (report.skill.error) o.log('warn', `aio skill: could not install: ${report.skill.error}`);
    else o.log('info', `aio skill: ${done.join('; ') || 'no target'}`);
    for (const x of refused) o.log('warn', `aio skill: left ${x.path} (${x.state}${x.note ? `: ${x.note}` : ''})`);
    if (report.aio) o.log(report.aio.action === 'failed' || report.aio.action === 'kept_existing' ? 'warn' : 'info', `aio: ${report.aio.message}`);
  }
  return report;
}
