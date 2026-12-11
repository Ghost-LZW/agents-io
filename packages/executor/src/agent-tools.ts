import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import {
  badModelSource,
  collectSkillInputsFromModules,
  CommandModelSource,
  defaultSkillStatePaths,
  EXEC_AGENT_TOOLS_LIMITS,
  harnessMatchesInstance,
  installSkill,
  resolveSkillTargets,
  ModelSourceSection,
  planSkillProfiles,
  recheckSkillProfiles,
  skillProfileLabel,
  skillProfilesReport,
  tildePath,
  type ExecAgentTools,
  type SkillOpOptions,
  type SkillProfilePlan,
  type SkillRecordInfo,
} from '@agents-io/protocol';
import { ensureKeeperAioLink } from './aio-link.js';
import type { ExecLog } from './bindings.js';
import { loadExecutorHarnessModules } from './config.js';
import { herdrHomesOfPlans, HerdrIntegrations, locateHerdr, type HerdrRun } from './herdr-integration.js';
import { sessionHookHomesOfPlans, type SessionHooks } from './session-hooks.js';
import type { ExecutorSkillSets } from './skill-sets.js';
import { defaultConfigPath } from './paths.js';
import { readLoginShellPath } from './shell-path.js';

/*
 * What the executor keeps for the agents on its machine, so that no person, persona or SSH session
 * has to: at each start (an update starts the new version, a config change hands over to a new
 * process) it installs the aio skill where the agents of its harnesses read skills (`aio skill
 * install`, never over an edited or foreign file, refusing unsafe directories), and under `aio exec
 * keep` makes sure `aio` runs the current slot (`ensureKeeperAioLink`), and puts herdr's integration in
 * the same harness homes (`HerdrIntegrations`, when herdr is here). The outcome goes to the host
 * in `hello.agentTools` and to the log. The install record (`skills.json`) is kept in the executor's
 * own state directory (`skillRecordPath`), so where the user's state directory stands (one owned by
 * root, say) never decides whether the agents get the skill; `aio skill` by hand on this machine
 * uses the running executor's record too.
 */

/** Where an executor with state directory `stateDir` keeps the install record of the aio skill. */
export const skillRecordPath = (stateDir: string): string => join(stateDir, 'agent-tools', 'skills.json');

/** The parts of the config the skill needs, read as they are (a missing or unreadable config never blocks `aio skill`). */
function readOptionalExecutorConfig(configPath: string): { harnesses?: unknown; env?: Record<string, unknown>; models?: unknown; observe?: Record<string, unknown> } {
  try {
    if (!existsSync(configPath)) return {};
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const c = parsed as { harnesses?: unknown; env?: unknown; models?: unknown; observe?: unknown };
      const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
      return { harnesses: c.harnesses, ...(obj(c.env) ? { env: obj(c.env) } : {}), models: c.models, ...(obj(c.observe) ? { observe: obj(c.observe) } : {}) };
    }
  } catch {
    // Missing or unreadable config never blocks `aio skill`.
  }
  return {};
}

const readOptionalExecutorHarnesses = (configPath: string): unknown => readOptionalExecutorConfig(configPath).harnesses;

/**
 * Every harness + profile of this machine and its config dir (`planSkillProfiles`): the harness
 * modules' own dirs, the config's instances (their key or `env`) and variables. `paths`: where to look
 * for the harnesses' programs (the service's `PATH` and the login shell's).
 */
export async function planExecutorSkillProfiles(o: { configPath: string; env?: NodeJS.ProcessEnv; paths?: (string | undefined)[] }): Promise<SkillProfilePlan[]> {
  const env = o.env ?? process.env;
  const cfg = readOptionalExecutorConfig(o.configPath);
  return planSkillProfiles({
    modules: await loadExecutorHarnessModules(),
    harnesses: cfg.harnesses,
    ...(cfg.env ? { sharedEnv: cfg.env } : {}),
    configBaseDir: dirname(o.configPath),
    env,
    paths: o.paths ?? [env.PATH],
  });
}

/** How long the catalog's names (`models.list`) are waited for when the report is made. */
const CATALOG_WAIT_MS = 3000;

/** The catalog's names and harnesses, when the config has a model resolver and it answers in time; else none. */
async function catalogNames(configPath: string, env: NodeJS.ProcessEnv): Promise<{ name: string; harness: string }[]> {
  const raw = readOptionalExecutorConfig(configPath).models;
  if (raw === undefined || !Value.Check(ModelSourceSection, raw) || badModelSource(raw)) return [];
  const source = new CommandModelSource(() => raw, () => {}, env);
  const l = await source.list(undefined, 0, CATALOG_WAIT_MS).catch(() => undefined);
  return l?.ok ? l.value.map((e) => ({ name: e.name, harness: e.harness })) : [];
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

/**
 * The executor's herdr integrations: herdr located as the executor uses it (`observe.herdr`,
 * `observe.herdrPath`, else on the service's PATH or the login shell's).
 */
export function executorHerdrIntegrations(o: { configPath: string; env?: NodeJS.ProcessEnv; readLoginPath?: () => Promise<string | undefined>; run?: HerdrRun; uid?: number }): HerdrIntegrations {
  const env = o.env ?? process.env;
  return new HerdrIntegrations({
    env,
    ...(o.run ? { run: o.run } : {}),
    ...(o.uid !== undefined ? { uid: o.uid } : {}),
    locate: async () => {
      const obs = readOptionalExecutorConfig(o.configPath).observe ?? {};
      const loginPath = await readLoginShellPath({ env, ...(o.readLoginPath ? { readLoginPath: o.readLoginPath } : {}) }).catch(() => undefined);
      return locateHerdr({ herdr: obs.herdr, herdrPath: obs.herdrPath, paths: [env.PATH, loginPath], home: resolve(env.HOME?.trim() || homedir()) });
    },
  });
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
  /** herdr's integration, put in the same homes as the skill (absent: left alone). */
  herdr?: HerdrIntegrations;
  /** agents-io's session hook, put in the same homes as the skill (absent: left alone). */
  sessionHooks?: SessionHooks;
  /** The hosts' skill sets (feature `skills`): told the skills folders the aio skill went into, where they go too. */
  skillSets?: ExecutorSkillSets;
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

  // The agents run with the service's PATH (driven) and the login shell's (opened by hand).
  const loginPath = await readLoginShellPath({ env, ...(o.readLoginPath ? { readLoginPath: o.readLoginPath } : {}) }).catch(() => undefined);
  const catalog = catalogNames(o.configPath, env);
  let plans: SkillProfilePlan[] = [];
  let installed: ReturnType<typeof installSkill> | undefined;
  try {
    plans = await planExecutorSkillProfiles({ configPath: o.configPath, env, paths: [env.PATH, loginPath] });
    // Every harness + profile's dir that takes it (the shared one among them), and the ones `aio skill` by hand finds.
    const byHand = await collectExecutorSkillOptions({ configPath: o.configPath, env, stateDir: o.stateDir });
    const opts = { ...byHand, extraDirs: [...(byHand.extraDirs ?? []), ...plans.filter((p) => p.install).map((p) => p.skillDir)] };
    installed = installSkill(opts);
    // The hosts' skill sets go into the same folders.
    o.skillSets?.setBases(resolveSkillTargets(opts));
    const { targets, record } = installed;
    report.skill.targets = targets.slice(0, L.maxTargets).map((t) => ({
      path: cut(t.path, L.pathChars),
      state: t.state,
      ...(t.note !== undefined ? { note: cut(t.note, L.textChars) } : {}),
    }));
    if (record) report.skill.record = recordReport(record);
  } catch (e) {
    report.skill.error = cut(messageOf(e), L.textChars);
    // No folder found: the skill sets are not installed either (their report says so), and nothing waits on it.
    if (o.skillSets && !o.skillSets.hasBases()) o.skillSets.setBases([]);
  }
  if (plans.length) {
    report.skill.profiles = skillProfilesReport(plans, {
      ...(installed ? { targets: installed.targets } : {}),
      ...(report.skill.error !== undefined ? { error: report.skill.error } : {}),
      catalog: await catalog,
      matches: (harness, inst) => harnessMatchesInstance(harness, inst),
    });
    report.skill.home = cut(resolve(env.HOME?.trim() || homedir()), L.pathChars);
  }

  if (o.herdr) {
    await o.herdr.ensure(herdrHomesOfPlans(plans));
    const h = await o.herdr.report();
    if (h) report.herdr = h;
  }

  if (o.sessionHooks) {
    o.sessionHooks.ensure(sessionHookHomesOfPlans(plans));
    const h = o.sessionHooks.report();
    if (h) report.sessionHooks = h;
  }

  if (o.slotsDir !== undefined) {
    try {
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
    for (const p of report.skill.profiles ?? [])
      if (p.state === 'missing') o.log('info', `aio skill: ${skillProfileLabel(p)} (${tildePath(p.configDir, report.skill.home)}): ${p.state.replace('_', ' ')}${p.reason ? `, ${p.reason}` : ''}`);
    const rec = report.skill.record;
    if (rec) o.log(rec.path ? 'info' : 'warn', rec.path ? `aio skill: install record kept in ${rec.path}${rec.note ? ` (${rec.note})` : ''}` : `aio skill: install record not kept${rec.note ? ` (${rec.note})` : ''}`);
    if (report.herdr) logHerdrHomes(o.log, report.herdr.homes);
    if (report.sessionHooks) logSessionHookHomes(o.log, report.sessionHooks);
    if (report.aio) o.log(report.aio.action === 'failed' || report.aio.action === 'kept_existing' ? 'warn' : 'info', `aio: ${report.aio.message}`);
  }
  return report;
}

/** What became of herdr's integration in each home, for the log: a failure as a warning, the rest in one line. */
export function logHerdrHomes(log: ExecLog, homes: NonNullable<ExecAgentTools['herdr']>['homes']): void {
  const ok = homes.filter((h) => h.state === 'current' || h.state === 'installed').map((h) => `${h.state} ${h.configDir}`);
  if (ok.length) log('info', `herdr integration: ${ok.join('; ')}`);
  for (const h of homes) if (h.state === 'failed') log('warn', `herdr integration: ${h.target} in ${h.configDir} failed: ${h.note ?? 'unknown'}`);
}

/** What became of the session hook in each home, for the log: a failure as a warning, the rest in one line. */
export function logSessionHookHomes(log: ExecLog, r: NonNullable<ExecAgentTools['sessionHooks']>): void {
  if (r.note) log('warn', `session hooks: ${r.note}`);
  const ok = r.homes.filter((h) => h.state === 'current' || h.state === 'installed').map((h) => `${h.state} ${h.file ?? h.configDir}`);
  if (ok.length) log('info', `session hooks: ${ok.join('; ')}`);
  for (const h of r.homes) if (h.state === 'failed') log('warn', `session hooks: ${h.harness} in ${h.file ?? h.configDir} failed: ${h.note ?? 'unknown'}`);
}

/** The report as a hello carries it: the profiles looked at again (`recheckSkillProfiles`), so one removed or edited since the start says so. */
export function agentToolsNow(r: ExecAgentTools): ExecAgentTools {
  return r.skill.profiles ? { ...r, skill: { ...r.skill, profiles: recheckSkillProfiles(r.skill.profiles) } } : r;
}
