import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { execError, execRefusedField, type ExecError, type ExecOpenCmd, type HarnessOpenArgs, type RunSpec } from '@agents-io/protocol';
import type { ExecutorConfig, Instance } from './config.js';
import { expandHome } from './paths.js';

/*
 * Open arguments are built from the executor's config, never forwarded (docs/design/host-executor
 * §4.7). The host may send exactly: the instance's executor-local name, a cwd, a native id to
 * resume, `run` (model, effort, mode, profile *name*), instructions, `disallowedTools`,
 * `isolatedPosture`, `pane` (feature `pane`: where and when, never what runs), `namedModel` (feature
 * `models`: a name this machine's resolver turns into settings here, never settings), and per kind an
 * `options` allowlist (empty for every kind so far). Anything
 * else is refused `field_refused`, naming it, so a host-side mistake shows instead of half applying.
 * Binary, config dir, env, profiles, MCP and adapter settings come from the instance's entry.
 */

/** The `options` keys a host may send, per adapter kind (§4.7: none yet). */
export const HOST_OPTIONS_ALLOWED: Readonly<Record<string, readonly string[]>> = {};

/** What a host's `open` asked for that a rebuild needs again: the body without the envelope, as sent. */
export type OpenBody = Pick<ExecOpenCmd, 'harness' | 'cwd' | 'resume' | 'importHistory' | 'run' | 'instructions' | 'disallowedTools' | 'isolatedPosture' | 'options' | 'pane' | 'namedModel'>;

export type Planned<T> = { ok: true; value: T } | { ok: false; error: ExecError; reason?: CwdRefusal };
const refuse = (error: ExecError, reason?: CwdRefusal): { ok: false; error: ExecError; reason?: CwdRefusal } => ({ ok: false, error, ...(reason ? { reason } : {}) });

/** Why a cwd is refused, for a `place.check` answer's `detail.reason` (the message says it to people). */
export type CwdRefusal = 'not_absolute' | 'outside_roots' | 'missing' | 'not_a_directory' | 'unreadable';

/** The first host field outside the closed lists, as `field_refused`; `undefined` when every field may be used. */
export function refusedField(cmd: Readonly<Record<string, unknown>>, instance: Instance | undefined): ExecError | undefined {
  const field = execRefusedField(cmd, instance ? (HOST_OPTIONS_ALLOWED[instance.kind] ?? []) : []);
  return field === undefined ? undefined : execError('field_refused', `the host may not set ${field} on this machine; the executor config decides it`);
}

/** The instance a host names, or `harness_unknown`. */
export function instanceOf(cfg: ExecutorConfig, name: string): Planned<Instance> {
  const i = cfg.instances.get(name);
  if (!i) return refuse(execError('harness_unknown', `no harness "${name}" in this machine's executor config (it has ${[...cfg.instances.keys()].join(', ') || 'none'})`));
  if (i.unavailable) return refuse(execError('harness_unknown', `harness "${name}" cannot run on this machine: ${i.unavailable}`));
  return { ok: true, value: i };
}

const within = (p: string, root: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/**
 * The working directory for a host's cwd (absent: the config's `defaultCwd`): `~` expanded,
 * normalized, then it and its realpath must be under `cwdRoots` (`cwd_refused`), and it must be a
 * directory this user can enter and read (`cwd_missing`). Each message gives the reason and the path
 * as sent. Answers the realpath.
 */
export function resolveCwd(sent: string | undefined, cfg: ExecutorConfig): Planned<string> {
  const raw = sent ?? cfg.defaultCwd;
  const as = sent === undefined ? `the default cwd "${raw}"` : `cwd "${raw}"`;
  const expanded = expandHome(raw);
  if (!isAbsolute(expanded)) return refuse(execError('cwd_refused', `${as} is not an absolute path`), 'not_absolute');
  const norm = resolve(expanded);
  const roots = cfg.cwdRoots;
  const rootList = roots.join(', ');
  if (!roots.some((r) => within(norm, r))) return refuse(execError('cwd_refused', `${as} is outside this machine's cwdRoots (${rootList})`), 'outside_roots');
  let real: string;
  try {
    real = realpathSync(norm);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return refuse(execError('cwd_missing', code === 'ENOENT' || code === 'ENOTDIR' ? `${as} does not exist on this machine` : `${as} cannot be read (${code})`), code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable');
  }
  const realRoots = roots.map((r) => {
    try {
      return realpathSync(r);
    } catch {
      return r;
    }
  });
  if (!roots.some((r) => within(real, r)) && !realRoots.some((r) => within(real, r)))
    return refuse(execError('cwd_refused', `${as} resolves to ${real}, outside this machine's cwdRoots (${rootList})`), 'outside_roots');
  try {
    if (!statSync(real).isDirectory()) return refuse(execError('cwd_missing', `${as} is not a directory`), 'not_a_directory');
    accessSync(real, constants.R_OK | constants.X_OK);
  } catch (e) {
    return refuse(execError('cwd_missing', `${as} cannot be read (${(e as NodeJS.ErrnoException).code})`), 'unreadable');
  }
  return { ok: true, value: real };
}

/**
 * A host's `run` on this instance: the instance's own name for `harness` (the host's name for it
 * means nothing here), model and effort from the host or else the instance's defaults; `profile`
 * stays a name, which the adapter looks up in the instance's profiles and else maps to its own
 * default for that name, exactly as in-process; `aliases` as sent.
 */
export function runFor(sent: RunSpec, instance: Instance): RunSpec {
  const model = sent.model || instance.run.model || instance.module.defaults?.model || '';
  const effort = sent.effort ?? instance.run.effort;
  return {
    harness: instance.name,
    model,
    ...(effort !== undefined ? { effort } : {}),
    ...(sent.mode !== undefined ? { mode: sent.mode } : {}),
    profile: sent.profile,
    // Feature `run.aliases`: the session's own roles' models, which the adapter (or the pane's command) sets (`runAliasEnv`).
    ...(sent.aliases !== undefined && Object.keys(sent.aliases).length ? { aliases: sent.aliases } : {}),
    // Feature `run.provider`: the provider it starts with, applied where the open is planned (`withProvider`).
    ...(sent.provider !== undefined ? { provider: sent.provider } : {}),
    // Feature `run.settings`: the harness's own settings and variables, which the adapter (or the pane's command) lays over every layer.
    ...(sent.settings !== undefined && Object.keys(sent.settings).length ? { settings: sent.settings } : {}),
    ...(sent.env !== undefined && Object.keys(sent.env).length ? { env: sent.env } : {}),
  };
}

/** The adapter options of every open: the instance's own, and its profiles where the kind reads them from the open. */
function optionsFor(instance: Instance): Record<string, unknown> | undefined {
  const o = { ...instance.options, ...(instance.module.profilesInOpen && Object.keys(instance.profiles).length ? { profiles: instance.profiles } : {}) };
  return Object.keys(o).length ? o : undefined;
}

/** `HarnessOpenArgs` for a host's `open`, without the session key and generation the binding adds. */
export function planOpen(cmd: Readonly<Record<string, unknown>> & OpenBody, cfg: ExecutorConfig): Planned<{ instance: Instance; args: Omit<HarnessOpenArgs, 'sessionKey' | 'generation'> }> {
  const named = cfg.instances.get(cmd.harness);
  const refused = refusedField({ op: 'open', ...cmd }, named);
  if (refused) return refuse(refused);
  const inst = instanceOf(cfg, cmd.harness);
  if (!inst.ok) return inst;
  if (inst.value.mode === 'observe') {
    // Adopting a terminal agent (observe-only §2.2): it runs where the person started it; `run` is a placeholder; `resume` names it.
    if (cmd.resume === undefined) return refuse(execError('observe_gone', `${cmd.harness} adopts a terminal agent a person started here: give its conversation id (resume) from the observed list`));
    return { ok: true, value: { instance: inst.value, args: { cwd: '/', run: runFor(cmd.run, inst.value), resume: cmd.resume } } };
  }
  // A pane-only instance (session-placement §5.3): its terminal UI in a new herdr tab, never headless.
  if (inst.value.mode === 'pane' && cmd.pane === undefined) return refuse(execError('pane_unsupported', `${cmd.harness} runs only in a new herdr tab on this machine (a pane-only instance): open it with pane`, { reason: 'pane_only' }));
  const cwd = resolveCwd(cmd.cwd, cfg);
  if (!cwd.ok) return cwd;
  const instance = inst.value;
  const options = optionsFor(instance);
  return {
    ok: true,
    value: {
      instance,
      args: {
        cwd: cwd.value,
        run: runFor(cmd.run, instance),
        ...(cmd.resume !== undefined ? { resume: cmd.resume } : {}),
        ...(cmd.resume && cmd.importHistory && instance.kind === 'acp' ? { importHistory: true } : {}),
        ...(cmd.instructions !== undefined ? { instructions: cmd.instructions } : {}),
        ...(cmd.disallowedTools !== undefined ? { disallowedTools: cmd.disallowedTools } : {}),
        ...(cmd.isolatedPosture !== undefined ? { isolatedPosture: cmd.isolatedPosture } : {}),
        ...(options ? { options } : {}),
      },
    },
  };
}

/**
 * Feature `run.provider` (decision 84): an open's plan with the provider its run names, as this machine
 * found it (`providerLaunch`): in a pane the instance itself starts with that home and settings file
 * (Claude Code `CLAUDE_CONFIG_DIR` and `--settings`, Codex `CODEX_HOME` and its `-c`), so the terminal
 * UI and the files the executor follows it by are that home's; headless, whose adapter is built once,
 * through the run (its home as a variable, Codex's `-c` keys and a settings file's keys as settings,
 * under the session's own). A provider of another harness kind is refused.
 */
export function withProvider(
  plan: { instance: Instance; args: Omit<HarnessOpenArgs, 'sessionKey' | 'generation'> },
  found: { kind: string; launch: { env: Record<string, string | undefined>; launch: Record<string, unknown>; config?: Record<string, string>; settingsFile?: string } } | undefined,
  pane: boolean,
): Planned<{ instance: Instance; args: Omit<HarnessOpenArgs, 'sessionKey' | 'generation'> }> {
  const id = plan.args.run.provider;
  if (id === undefined) return { ok: true, value: plan };
  const inst = plan.instance;
  if (!found) return refuse(execError('provider_unknown', `no provider ${id} on this machine: aio providers lists them`, { provider: id }));
  const kind = inst.kind === 'acp' ? 'agy' : inst.kind;
  if (found.kind !== kind) return refuse(execError('provider_other_harness', `${id} is a provider of ${found.kind}; ${inst.name} runs ${kind}`, { provider: id, kind: found.kind }));
  const l = found.launch;
  if (pane) {
    const launch = (inst.launch ?? {}) as Record<string, unknown>;
    const config = { ...((launch.config as Record<string, unknown> | undefined) ?? {}), ...(l.config ?? {}) };
    const instance: Instance = {
      ...inst,
      env: { ...inst.env, ...l.env },
      launch: { ...launch, ...l.launch, ...(Object.keys(config).length ? { config } : {}) },
    };
    return { ok: true, value: { instance, args: plan.args } };
  }
  const env = Object.fromEntries(Object.entries(l.env).filter((e): e is [string, string] => e[1] !== undefined));
  // A shared ACP process already runs under its own home's environment. Don't
  // pass it as a per-session variable (which ACP has to report as ignored).
  if (kind === 'agy' && env.ANTIGRAVITY_CLI_CONFIG_DIR === inst.env?.ANTIGRAVITY_CLI_CONFIG_DIR) delete env.ANTIGRAVITY_CLI_CONFIG_DIR;
  let fileSettings: Record<string, unknown> = {};
  if (l.settingsFile) {
    try {
      const v = JSON.parse(readFileSync(l.settingsFile, 'utf8')) as unknown;
      if (v && typeof v === 'object' && !Array.isArray(v)) fileSettings = v as Record<string, unknown>;
    } catch {
      return refuse(execError('provider_unknown', `${id}: its settings file does not read now`, { provider: id }));
    }
  }
  const run = plan.args.run;
  const settings = { ...fileSettings, ...(l.config ?? {}), ...(run.settings ?? {}) };
  const runEnv = { ...env, ...(run.env ?? {}) };
  return {
    ok: true,
    value: {
      instance: inst,
      args: { ...plan.args, run: { ...run, ...(Object.keys(settings).length ? { settings } : {}), ...(Object.keys(runEnv).length ? { env: runEnv } : {}) } },
    },
  };
}

/** The open body a binding keeps for a rebuild: the host's fields as sent (the envelope and reachToken dropped). */
export function openBodyOf(cmd: ExecOpenCmd): OpenBody {
  const { harness, cwd, resume, run, instructions, disallowedTools, isolatedPosture, options, pane, namedModel } = cmd;
  return {
    harness,
    run,
    ...(cwd !== undefined ? { cwd } : {}),
    ...(resume !== undefined ? { resume } : {}),
    ...(instructions !== undefined ? { instructions } : {}),
    ...(disallowedTools !== undefined ? { disallowedTools } : {}),
    ...(isolatedPosture !== undefined ? { isolatedPosture } : {}),
    ...(options !== undefined ? { options } : {}),
    ...(pane !== undefined ? { pane } : {}),
    // A name, never settings (PL-2): a rebuild resolves it again.
    ...(namedModel !== undefined ? { namedModel } : {}),
  };
}
