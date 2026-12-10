import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  collectSkillInputsFromModules,
  defaultSkillStatePaths,
  EXEC_AGENT_TOOLS_LIMITS,
  installSkill,
  type ExecAgentTools,
  type SkillOpOptions,
  type SkillRecordInfo,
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
 * in `hello.agentTools` and to the log. The install record (`skills.json`) is kept in the executor's
 * own state directory (`skillRecordPath`), so where the user's state directory stands (one owned by
 * root, say) never decides whether the agents get the skill; `aio skill` by hand on this machine
 * uses the running executor's record too.
 */

/** Where an executor with state directory `stateDir` keeps the install record of the aio skill. */
export const skillRecordPath = (stateDir: string): string => join(stateDir, 'agent-tools', 'skills.json');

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

/**
 * Where `aio skill` puts the skill on this machine: the shared directories and each configured
 * harness's own; with `stateDir` (an executor's), its install record first (`skillRecordPath`),
 * then the user's (`defaultSkillStatePaths`, read for copies a hand-run install recorded there).
 */
export async function collectExecutorSkillOptions(
  opts: { configPath?: string; env?: NodeJS.ProcessEnv; dir?: string; stateDir?: string } = {},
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
    ...(opts.stateDir !== undefined ? { stateFiles: [skillRecordPath(opts.stateDir), ...defaultSkillStatePaths({ env })] } : {}),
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

/** The record where the report carries it: the place used, and why the ones before it were passed over. */
function recordReport(r: SkillRecordInfo): NonNullable<ExecAgentTools['skill']['record']> {
  const L = EXEC_AGENT_TOOLS_LIMITS;
  const why = r.unusable.map((u) => `${u.path}: ${u.problem}`).join('; ');
  return { ...(r.path !== undefined ? { path: cut(r.path, L.pathChars) } : {}), ...(why ? { note: cut(why, L.textChars) } : {}) };
}

/** Install the aio skill and, under the keeper, keep `aio`; never throws: a failure is in the report. */
export async function keepAgentTools(o: KeepAgentToolsOptions): Promise<ExecAgentTools> {
  const env = o.env ?? process.env;
  const L = EXEC_AGENT_TOOLS_LIMITS;
  const report: ExecAgentTools = { at: Date.now(), skill: { targets: [] } };

  try {
    const { targets, record } = installSkill(await collectExecutorSkillOptions({ configPath: o.configPath, env, stateDir: o.stateDir }));
    report.skill.targets = targets.slice(0, L.maxTargets).map((t) => ({
      path: cut(t.path, L.pathChars),
      state: t.state,
      ...(t.note !== undefined ? { note: cut(t.note, L.textChars) } : {}),
    }));
    if (record) report.skill.record = recordReport(record);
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
    const refusedState = (x: { state: string }) => x.state === 'modified' || x.state === 'unsafe' || x.state === 'failed';
    const refused = t.filter(refusedState);
    const done = t.filter((x) => !refusedState(x)).map((x) => `${x.state} ${x.path}`);
    if (report.skill.error) o.log('warn', `aio skill: could not install: ${report.skill.error}`);
    else o.log('info', `aio skill: ${done.join('; ') || 'no target'}`);
    for (const x of refused) o.log('warn', `aio skill: left ${x.path} (${x.state}${x.note ? `: ${x.note}` : ''})`);
    const rec = report.skill.record;
    if (rec) o.log(rec.path ? 'info' : 'warn', rec.path ? `aio skill: install record kept in ${rec.path}${rec.note ? ` (${rec.note})` : ''}` : `aio skill: install record not kept${rec.note ? ` (${rec.note})` : ''}`);
    if (report.aio) o.log(report.aio.action === 'failed' || report.aio.action === 'kept_existing' ? 'warn' : 'info', `aio: ${report.aio.message}`);
  }
  return report;
}
