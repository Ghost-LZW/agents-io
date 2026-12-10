import { createHash } from 'node:crypto';
import { accessSync, constants as fsConstants, existsSync as fsExistsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import type { ExecSkillProfile } from './agent-tools.js';
import { EXEC_AGENT_TOOLS_LIMITS } from './agent-tools.js';
import { AIO_SKILL_NAME, AIO_SKILL_SHA256 } from './aio-skill.js';
import type { HarnessModule } from './harness-module.js';
import { instanceEnvDir, type SkillInstallState, type SkillTargetResult } from './skill-install.js';

/*
 * Where each harness + profile of a machine reads skills (`ExecSkillProfile`): a harness reads its
 * user skills from one config directory, and two profiles of one harness may read different ones
 * (Claude Code's `~/.claude` and a `CLAUDE_CONFIG_DIR=~/.config/claude` profile; Codex's `~/.codex`
 * and a `CODEX_HOME`). From the harness modules' `defaults.skillDirs` and the executor's config, one
 * entry per config dir: the harness's own (`homeDir`), one a variable of the executor names, one a
 * configured instance names (its own key or `env`), another usual place that exists (`defaultDirs`),
 * and the shared `~/.agents/skills`; the instances that run with each, with their profiles. Which of
 * them the aio skill goes into (`install`) and, for the rest, why not: not installed here, or the
 * harness's own dir not made yet. The install's result and a later look make the state.
 */

export type SkillProfileVia = 'default' | 'env' | 'instance' | 'known' | 'shared';

/** One config dir of the plan: where the skill would go, and why it does not when it does not. */
export interface SkillProfilePlan {
  harness: string;
  configDir: string;
  skillDir: string;
  via: SkillProfileVia[];
  env: string[];
  instances: { name: string; kind: string; flavor?: string; profiles: string[] }[];
  /** The aio skill goes here (else `state` and `reason` say why not). */
  install: boolean;
  /** herdr's integration of the harness (`SkillDirSpec.herdr`) and the variable that names this dir to it. */
  herdr?: { target: string; env?: string };
  /** agents-io's session hook of the harness (`SkillDirSpec.sessionHook`). */
  sessionHook?: 'claude-code' | 'codex' | 'agy';
  state?: 'missing' | 'not_applicable';
  reasonCode?: string;
  reason?: string;
}

export interface PlanSkillProfilesOptions {
  modules: readonly Pick<HarnessModule, 'kind' | 'defaults'>[];
  /** The config's raw `harnesses` section (unknown keys are fine). */
  harnesses?: unknown;
  /** The config's `env` for every instance (`"env:NAME"` read from `env`). */
  sharedEnv?: Readonly<Record<string, unknown>>;
  /** Relative instance paths resolve against it (the config file's directory). */
  configBaseDir?: string;
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  /** Where to look for a harness's program: `PATH`-style lists (the service's, the login shell's). */
  paths?: readonly (string | undefined)[];
  existsSync?: (path: string) => boolean;
  /** Tests: whether `path` is an executable file. */
  isProgram?: (path: string) => boolean;
}

function expandHome(p: string, home: string): string {
  if (p === '~') return home;
  if (p.startsWith('~/')) return join(home, p.slice(2));
  return p;
}

function realpathSafe(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function defaultIsProgram(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const recordOf = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** The harness + profile config dirs of a machine, and which get the skill. Pure but for looking at the file system. */
export function planSkillProfiles(opts: PlanSkillProfilesOptions): SkillProfilePlan[] {
  const env = opts.env ?? process.env;
  const home = resolve(opts.home ?? (env.HOME?.trim() || homedir()));
  const exists = opts.existsSync ?? fsExistsSync;
  const isProgram = opts.isProgram ?? defaultIsProgram;
  const baseDir = opts.configBaseDir ?? process.cwd();
  const pathDirs = [...new Set(opts.paths?.length ? opts.paths.flatMap((p) => (p ?? '').split(delimiter)).filter(Boolean) : (env.PATH ?? '').split(delimiter).filter(Boolean))];
  const onPath = (name: string): boolean => pathDirs.some((d) => isProgram(join(d, name)));
  const toPath = (raw: string): string => {
    const e = expandHome(raw.trim(), home);
    return isAbsolute(e) ? resolve(e) : resolve(baseDir, e);
  };
  /** Whether an instance's program (its key, else the harness's own name) is here. */
  const programHere = (raw: unknown, fallback: string | undefined): boolean => {
    if (typeof raw === 'string' && raw.trim()) {
      const v = raw.trim();
      return v.startsWith('~') || v.startsWith('.') || v.includes('/') ? isProgram(toPath(v)) : onPath(v);
    }
    return fallback !== undefined && onPath(fallback);
  };
  const entries = Object.entries(recordOf(opts.harnesses));
  const sharedEnv = recordOf(opts.sharedEnv);

  const plans: SkillProfilePlan[] = [];
  const byKey = new Map<string, SkillProfilePlan>();
  const row = (harness: string, configDir: string, subdir: string): SkillProfilePlan => {
    const key = `${harness}\0${realpathSafe(configDir)}`;
    let p = byKey.get(key);
    if (!p) {
      p = { harness, configDir, skillDir: join(configDir, subdir), via: [], env: [], instances: [], install: false };
      byKey.set(key, p);
      plans.push(p);
    }
    return p;
  };
  const addVia = (p: SkillProfilePlan, v: SkillProfileVia) => {
    if (!p.via.includes(v)) p.via.push(v);
  };

  const shared = row('shared', join(home, '.agents'), 'skills');
  addVia(shared, 'shared');
  shared.install = true;

  for (const mod of opts.modules) {
    for (const spec of mod.defaults?.skillDirs ?? []) {
      const harness = spec.flavor ?? mod.kind;
      const insts = entries.filter(([, e]) => {
        const r = recordOf(e);
        return r.use === mod.kind && (spec.flavor === undefined || r.flavor === spec.flavor);
      });
      const installed = (spec.program !== undefined && onPath(spec.program)) || insts.some(([, e]) => programHere(spec.programKey ? recordOf(e)[spec.programKey] : undefined, undefined));
      const configured = new Set<SkillProfilePlan>();
      // Wanted by its own settings (`configured`) but not on this machine: say so rather than make it.
      const notHere = new Map<SkillProfilePlan, string>();

      // The executor's own variable (`CLAUDE_CONFIG_DIR`): what an instance without its own dir reads.
      let fallback: SkillProfilePlan | undefined;
      for (const name of spec.env ?? []) {
        const raw = (typeof sharedEnv[name] === 'string' ? (sharedEnv[name] as string) : undefined) ?? env[name];
        const v = raw?.startsWith('env:') ? env[raw.slice(4)] : raw;
        if (!v?.trim()) continue;
        const p = row(harness, toPath(v), spec.subdir);
        addVia(p, 'env');
        if (!p.env.includes(name)) p.env.push(name);
        configured.add(p);
        fallback ??= p;
      }
      if (spec.homeDir) {
        const p = row(harness, toPath(spec.homeDir), spec.subdir);
        addVia(p, 'default');
        fallback ??= p;
      }
      for (const d of spec.defaultDirs ?? []) {
        const dir = toPath(d);
        if (!exists(dir)) continue;
        const p = row(harness, dir, spec.subdir);
        if (!p.via.includes('default')) addVia(p, 'known');
      }
      for (const [name, e] of insts) {
        const r = recordOf(e);
        const ownKey = spec.instanceDirKey && typeof r[spec.instanceDirKey] === 'string' ? (r[spec.instanceDirKey] as string) : undefined;
        const ownDir = ownKey?.trim() ? ownKey : instanceEnvDir(r, spec, env);
        // An instance that removes the variable (`env: { CLAUDE_CONFIG_DIR: null }`) reads the harness's own dir.
        const unset = (spec.env ?? []).some((v) => recordOf(r.env)[v] === null);
        const p = ownDir ? row(harness, toPath(ownDir), spec.subdir) : unset && spec.homeDir ? row(harness, toPath(spec.homeDir), spec.subdir) : fallback;
        if (!p) continue;
        if (ownDir) {
          addVia(p, 'instance');
          configured.add(p);
        }
        p.instances.push({ name, kind: mod.kind, ...(typeof r.flavor === 'string' ? { flavor: r.flavor } : {}), profiles: Object.keys(recordOf(r.profiles)) });
        if (ownDir && !programHere(spec.programKey ? r[spec.programKey] : undefined, spec.program)) {
          const prog = spec.programKey && typeof r[spec.programKey] === 'string' ? (r[spec.programKey] as string) : spec.program;
          if (prog) notHere.set(p, prog);
        }
      }

      for (const p of plans) {
        if (p.harness !== harness || p.via.includes('shared')) continue;
        if (spec.herdr) p.herdr = { target: spec.herdr, ...(spec.env?.[0] ? { env: spec.env[0] } : {}) };
        if (spec.sessionHook) p.sessionHook = spec.sessionHook;
        if (exists(p.configDir)) {
          p.install = true;
          continue;
        }
        const instHere = configured.has(p) && !notHere.has(p);
        if (installed && configured.has(p) && instHere) {
          p.install = true;
          continue;
        }
        if (!installed || notHere.has(p)) {
          const prog = notHere.get(p) ?? spec.program ?? harness;
          p.state = 'not_applicable';
          p.reasonCode = 'not_installed';
          p.reason = `${prog} is not installed on this machine (not found on PATH)`;
          continue;
        }
        p.state = 'missing';
        p.reasonCode = 'not_created';
        p.reason = `${p.configDir} does not exist yet: ${harness} has not run with this profile here; the skill goes in at the next executor start after it has`;
      }
    }
  }
  // The shared dir first, what is not installed here last; then by harness; within one, the dirs instances run with first.
  const rank = (p: SkillProfilePlan) => (p.via.includes('shared') ? 0 : p.state === 'not_applicable' ? 2 : 1);
  return plans.sort((a, b) => rank(a) - rank(b) || a.harness.localeCompare(b.harness) || Number(b.instances.length > 0) - Number(a.instances.length > 0));
}

/** The skill file a profile's dir holds. */
export const skillProfilePath = (p: Pick<SkillProfilePlan, 'skillDir'>): string => join(p.skillDir, AIO_SKILL_NAME, 'SKILL.md');

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** What an install's target says of a profile: `current`, or `refused` with why. */
function fromInstall(t: SkillTargetResult<SkillInstallState>): Pick<ExecSkillProfile, 'state' | 'reasonCode' | 'reason'> {
  switch (t.state) {
    case 'installed':
    case 'updated':
    case 'unchanged':
      return { state: 'current' };
    case 'modified':
      return { state: 'refused', reasonCode: 'edited', reason: 'the file there was edited or is not ours; left as is' };
    case 'unsafe':
      return { state: 'refused', reasonCode: 'unsafe', ...(t.note ? { reason: t.note } : {}) };
    default:
      return { state: 'refused', reasonCode: 'failed', ...(t.note ? { reason: t.note } : {}) };
  }
}

export interface SkillProfilesReportOptions {
  /** The install's targets (absent: the install did not run). */
  targets?: readonly SkillTargetResult<SkillInstallState>[];
  /** Why the install could not run at all. */
  error?: string;
  /** The catalog's names with their harness (`models.list`): each goes with the entries whose instances can take it. */
  catalog?: readonly { name: string; harness: string }[];
  /** Whether catalog harness `harness` runs on an instance of `kind` (and `flavor`): `harnessMatchesInstance`. */
  matches?: (harness: string, inst: { kind: string; flavor?: string }) => boolean;
}

/** The plan with the install's outcome, as `skill.profiles` carries it (bounded). */
export function skillProfilesReport(plans: readonly SkillProfilePlan[], o: SkillProfilesReportOptions = {}): ExecSkillProfile[] {
  const L = EXEC_AGENT_TOOLS_LIMITS;
  const byPath = new Map((o.targets ?? []).map((t) => [resolve(t.path), t]));
  const matches = o.matches ?? ((h: string, i: { kind: string; flavor?: string }) => h === i.kind || h === i.flavor);
  return plans.slice(0, L.maxProfiles).map((p) => {
    const path = skillProfilePath(p);
    let state: Pick<ExecSkillProfile, 'state' | 'reasonCode' | 'reason'>;
    if (!p.install) state = { state: p.state ?? 'missing', ...(p.reasonCode ? { reasonCode: p.reasonCode } : {}), ...(p.reason ? { reason: p.reason } : {}) };
    else if (o.error !== undefined) state = { state: 'missing', reasonCode: 'install_error', reason: o.error };
    else {
      const t = byPath.get(resolve(path));
      state = t ? fromInstall(t) : { state: 'missing', reasonCode: 'install_error', reason: 'the install did not reach this directory' };
    }
    const models = [...new Set((o.catalog ?? []).filter((m) => p.instances.some((i) => matches(m.harness, i))).map((m) => m.name))];
    return {
      harness: cut(p.harness, 64),
      via: [...p.via],
      configDir: cut(p.configDir, L.pathChars),
      path: cut(path, L.pathChars),
      ...state,
      ...(state.reason !== undefined ? { reason: cut(state.reason, L.textChars) } : {}),
      ...(p.env.length ? { env: p.env.slice(0, 8).map((e) => cut(e, L.nameChars)) } : {}),
      ...(p.instances.length
        ? {
            instances: p.instances.slice(0, L.maxNames).map((i) => ({
              name: cut(i.name, L.nameChars),
              ...(i.profiles.length ? { profiles: i.profiles.slice(0, L.maxNames).map((x) => cut(x, L.nameChars)) } : {}),
            })),
          }
        : {}),
      ...(models.length ? { models: models.slice(0, L.maxNames).map((x) => cut(x, L.nameChars)) } : {}),
    };
  });
}

/**
 * The report's profiles looked at again (at each hello): a copy that was current and is gone now is
 * `missing` (`removed`), one changed since is `refused` (`edited`); one that is there now where it
 * was missing is `current`. Never writes.
 */
export function recheckSkillProfiles(profiles: readonly ExecSkillProfile[], read: (path: string) => string | undefined = readOrUndefined): ExecSkillProfile[] {
  return profiles.map((p) => {
    if (p.state !== 'current' && !(p.state === 'missing' && p.reasonCode === 'removed')) return p;
    const text = read(p.path);
    const { reasonCode: _c, reason: _r, ...rest } = p;
    if (text === undefined) return { ...rest, state: 'missing', reasonCode: 'removed', reason: 'removed since the executor started; put back at its next start' };
    if (createHash('sha256').update(text).digest('hex') !== AIO_SKILL_SHA256) return { ...rest, state: 'refused', reasonCode: 'edited', reason: 'changed since the executor started; left as is' };
    return { ...rest, state: 'current' };
  });
}

function readOrUndefined(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}
