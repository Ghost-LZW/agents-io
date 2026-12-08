import { dirname, join } from 'node:path';
import {
  collectSkillInputsFromModules,
  hasCurrentSkill,
  runSkillAction,
  type SkillCliAction,
  type SkillOpOptions,
} from '@agents-io/protocol';
import { CommandError, ConfigError, readConfigFile } from '@agents-io/kernel';
import { builtinHarnesses } from './bundle.js';

export const SKILL_USAGE = 'usage: aio skill (install | status | remove) [--dir <path>] [--json]';

export interface DaemonSkillTenant {
  name: string;
  path: string;
  local: boolean;
}

export interface CollectDaemonSkillOptions {
  configPath?: string;
  env?: Readonly<Record<string, string | undefined>>;
  dir?: string;
  tenant?: DaemonSkillTenant;
}

function readOptionalConfigHarnesses(
  configPath: string | undefined,
  env: Readonly<Record<string, string | undefined>> | undefined,
): { harnesses?: unknown; configBaseDir?: string } {
  try {
    const { path, raw } = readConfigFile({
      ...(configPath !== undefined ? { path: configPath } : {}),
      ...(env !== undefined ? { env } : {}),
    });
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return {
        harnesses: (raw as { harnesses?: unknown }).harnesses,
        configBaseDir: dirname(path),
      };
    }
    return { configBaseDir: dirname(path) };
  } catch {
    return {};
  }
}

const ALLOWED_SKILL_FLAGS = new Set(['dir', 'json', 'config', 'env-file', 'help']);

/**
 * Collect `defaults.skillDirs` from `builtinHarnesses` and any optional `aio.config.json`,
 * never failing when no config file is present.
 */
export function collectDaemonSkillOptions(opts: CollectDaemonSkillOptions = {}): SkillOpOptions {
  const nonLocalTenantHome = opts.tenant && !opts.tenant.local ? dirname(opts.tenant.path) : undefined;
  const { harnesses, configBaseDir } = readOptionalConfigHarnesses(opts.configPath, opts.env);
  const { specs, instanceDirs } = collectSkillInputsFromModules({
    modules: builtinHarnesses.modules,
    harnesses,
    ...(configBaseDir !== undefined ? { configBaseDir } : {}),
    ...(nonLocalTenantHome !== undefined ? { home: nonLocalTenantHome } : {}),
    ...(opts.env !== undefined ? { env: opts.env } : {}),
  });

  if (nonLocalTenantHome !== undefined) {
    return {
      home: nonLocalTenantHome,
      specs,
      instanceDirs,
      ...(opts.dir !== undefined ? { extraDirs: [opts.dir] } : {}),
      includeDefaultTargets: false,
      stateFile: join(nonLocalTenantHome, 'skills.json'),
      ...(opts.env !== undefined ? { env: opts.env } : {}),
    };
  }

  return {
    specs,
    instanceDirs,
    ...(opts.dir !== undefined ? { extraDirs: [opts.dir] } : {}),
    ...(opts.env !== undefined ? { env: opts.env } : {}),
  };
}

export interface RunDaemonSkillArgs {
  rest: readonly string[];
  values?: Readonly<Record<string, unknown>>;
  dir?: string;
  json?: boolean;
  configPath?: string;
  env?: Readonly<Record<string, string | undefined>>;
  tenant?: DaemonSkillTenant;
}

/**
 * Execute `aio skill install|status|remove [--dir <path>] [--json]`.
 * Refuses host-home access under a non-local `--tenant` unless `--dir` is explicitly given.
 */
export function runDaemonSkill(args: RunDaemonSkillArgs): number {
  if (args.values) {
    for (const [k, v] of Object.entries(args.values)) {
      if (v !== undefined && !ALLOWED_SKILL_FLAGS.has(k)) {
        throw new ConfigError(`skill: unsupported option --${k}\n${SKILL_USAGE}`);
      }
    }
  }
  const [sub, ...extra] = args.rest;
  if (extra.length > 0 || (sub !== 'install' && sub !== 'status' && sub !== 'remove')) {
    throw new ConfigError(SKILL_USAGE);
  }
  if (args.dir !== undefined && !args.dir.trim()) {
    throw new ConfigError('skill: --dir requires a path');
  }
  if (args.tenant && !args.tenant.local) {
    if (!args.dir) {
      throw new CommandError(
        'forbidden',
        `--tenant ${args.tenant.name}: non-local tenant cannot access skills in the host home directory without --dir`,
      );
    }
    const trimmedDir = args.dir.trim();
    if (trimmedDir === '~' || trimmedDir.startsWith('~/') || trimmedDir.startsWith('~\\')) {
      throw new CommandError(
        'forbidden',
        `--tenant ${args.tenant.name}: non-local tenant cannot use ~ in --dir`,
      );
    }
  }
  const opts = collectDaemonSkillOptions({
    ...(args.configPath !== undefined ? { configPath: args.configPath } : {}),
    ...(args.env !== undefined ? { env: args.env } : {}),
    ...(args.dir !== undefined ? { dir: args.dir } : {}),
    ...(args.tenant !== undefined ? { tenant: args.tenant } : {}),
  });
  return runSkillAction(sub as SkillCliAction, { ...opts, ...(args.json ? { json: true } : {}) });
}

/** Return a quiet one-line hint for `aio serve` when no skill target holds a current copy. */
export function serveSkillHint(opts: { configPath?: string; env?: Readonly<Record<string, string | undefined>> } = {}): string | undefined {
  const skillOpts = collectDaemonSkillOptions(opts);
  if (hasCurrentSkill(skillOpts)) return undefined;
  return '[aio] tip: run `aio skill install` to install the aio-reach skill for hand-opened agents';
}
