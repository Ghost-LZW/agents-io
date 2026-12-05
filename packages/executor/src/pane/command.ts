import { defaultProfile, isEffort, layerResolvedSettings, permissionModeFor, type ClaudeProfile } from '@agents-io/harness-claude-code';
import type { RunSpec } from '@agents-io/protocol';
import { findOnPath, type Instance } from '../config.js';

/*
 * The command line and environment of a terminal UI in a pane (docs/design/session-placement §5.2,
 * HX-2): built here, from the executor's own instance config and what the host's `open` may say
 * (`run`, instructions, disallowed tools, the isolated posture), never sent by the host. Claude Code
 * only (step 1a):
 *
 *   claude (--session-id | --resume) <uuid> [--model <id>] [--effort <level>] --permission-mode <m>
 *          [--settings …] [--setting-sources …] [--plugin-dir …] [--add-dir …]
 *          [--disallowedTools …] [--append-system-prompt <instructions>] [-- <first message>]
 *
 * The uuid is the executor's, minted before the process starts; a start again after an exit (step
 * 1c) resumes the session's native id with `--resume`. No hooks, no bridge, no host MCP.
 * The environment is what the headless adapter would get here: the executor's own, the instance's
 * `env` over it (a `null` one removed), its `configDir` as `CLAUDE_CONFIG_DIR`, with the
 * parent-session markers unset (as `aio tui` does). Its `settings`, `settingSources`, `plugins` and
 * `additionalDirectories` go as the CLI's own flags, as the headless adapter passes them (not in the
 * isolated posture); its `mcpServers`, `skills` and `extraArgs` are not given to the terminal UI yet. The effort goes as `--effort` when it is a level Claude Code takes (as the
 * headless session checks it); another is left out and named in `note`.
 */

/** Markers of a Claude session an executor may itself run inside: inherited, they would make the pane's Claude a child session (no transcript). */
export const PARENT_SESSION_ENV = [
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_SESSION_ATTENDED',
];

/** Tools the headless adapter's isolated posture never offers (`harness/claude-code/src/adapter.ts`). */
const ISOLATED_DISALLOWED_TOOLS = ['PushNotification', 'Monitor', 'PowerShell', 'RemoteTrigger', 'CronCreate'];

/** The longest first message handed to the terminal UI (observe-only §5.3 step 1). */
export const PANE_PROMPT_MAX = 16 * 1024;

export interface PaneCommand {
  argv: string[];
  env: Record<string, string>;
  unset: string[];
  /** What the open asked for that the terminal UI does not take. */
  note?: string;
}

export interface PaneCommandArgs {
  uuid: string;
  /** Step 1c: start the conversation `uuid` again (`--resume <uuid>`) instead of a new one (`--session-id`). */
  resume?: boolean;
  run: RunSpec;
  /**
   * A resolved model's process settings (feature `models`, docs/design/session-placement §2.3):
   * its env over the instance's, its unset list after every layer (only variables a resolver may
   * change, PL-8; never `CLAUDE_CONFIG_DIR` or `PATH`). They reach the terminal UI through the
   * launcher's local socket only, never herdr, a shell line or the launcher's argv (PL-2, PL-9).
   */
  modelEnv?: Readonly<Record<string, string>>;
  modelUnset?: readonly string[];
  /** A resolved model's command-line settings (its `--settings` file, PL-8), layered with the instance's by `layerResolvedSettings`. */
  modelLaunchArgs?: readonly string[];
  instructions?: string;
  disallowedTools?: readonly string[];
  isolatedPosture?: boolean;
  prompt?: string;
}

const coded = (code: string, message: string, detail?: Record<string, unknown>) => Object.assign(new Error(message), { code, ...(detail ? { detail } : {}) });

/** The launch of a Claude Code instance in a pane; throws `pane_start_failed` (step `launch`) when there is no `claude` to run. */
/** The terminal UI's `--settings`: the instance's, with a resolved model's file layered over it (`layerResolvedSettings`); a refusal throws `model_unavailable`. */
function settingsArg(own: string | Record<string, unknown> | undefined, modelLaunchArgs: readonly string[] | undefined): string[] {
  const l = layerResolvedSettings(own as never, modelLaunchArgs);
  if (!l.ok) throw coded('model_unavailable', l.message, { step: 'launch' });
  return l.settings === undefined ? [] : ['--settings', typeof l.settings === 'string' ? l.settings : JSON.stringify(l.settings)];
}

export function claudePaneCommand(inst: Instance, a: PaneCommandArgs, base: Readonly<Record<string, string | undefined>>): PaneCommand {
  const launch = (inst.launch ?? {}) as { claudePath?: string; configDir?: string; settings?: string | Record<string, unknown>; settingSources?: string[]; plugins?: string[]; additionalDirectories?: string[] };
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined) env[k] = v;
  // The instance's `env` over it; a variable it sets to `null` is removed, as the headless adapter removes it.
  for (const [k, v] of Object.entries(inst.env)) {
    if (v !== undefined) env[k] = v;
    else delete env[k];
  }
  // A resolved model's env over the instance's (feature `models`).
  for (const [k, v] of Object.entries(a.modelEnv ?? {})) env[k] = v;
  if (launch.configDir) env.CLAUDE_CONFIG_DIR = launch.configDir;
  for (const k of a.modelUnset ?? []) delete env[k];
  const isolated = a.isolatedPosture === true;
  if (isolated) env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  const configured = launch.claudePath ?? 'claude';
  const file = configured.includes('/') ? configured : findOnPath(configured, env.PATH);
  if (!file) throw coded('pane_start_failed', `no ${configured} on this machine's PATH for ${inst.name}`, { step: 'launch' });
  const raw = (inst.profiles[a.run.profile] as ClaudeProfile | undefined) ?? defaultProfile(a.run.profile);
  const model = a.run.model || undefined;
  const mode = isolated ? 'default' : permissionModeFor(raw, model);
  const disallowed = [...new Set([...(raw.disallowedTools ?? []), ...(a.disallowedTools ?? []), ...(isolated ? ISOLATED_DISALLOWED_TOOLS : [])])];
  // The instance's flag-layer settings, setting sources, plugin and extra directories, as the headless
  // adapter gives them (none in the isolated posture); its `"env:NAME"` settings are already in `env`.
  const dirs = isolated ? [] : [...new Set([...(launch.additionalDirectories ?? []), ...((raw as { additionalDirectories?: string[] }).additionalDirectories ?? [])])];
  const layered = isolated
    ? []
    : [
        ...settingsArg(launch.settings, a.modelLaunchArgs),
        ...(launch.settingSources ? ['--setting-sources', launch.settingSources.join(',')] : []),
        ...(launch.plugins ?? []).flatMap((p) => ['--plugin-dir', p]),
        ...dirs.flatMap((d) => ['--add-dir', d]),
      ];
  const argv = [
    file,
    a.resume ? '--resume' : '--session-id',
    a.uuid,
    ...(model ? ['--model', model] : []),
    ...(isEffort(a.run.effort) ? ['--effort', a.run.effort] : []),
    '--permission-mode',
    mode,
    ...layered,
    ...(disallowed.length ? ['--disallowedTools', ...disallowed] : []),
    ...(a.instructions ? ['--append-system-prompt', a.instructions] : []),
    ...(a.prompt ? ['--', a.prompt] : []),
  ];
  const left = a.run.effort && !isEffort(a.run.effort) ? [`effort ${a.run.effort}`] : [];
  return { argv, env, unset: [...new Set([...PARENT_SESSION_ENV, ...(a.modelUnset ?? [])])], ...(left.length ? { note: `the terminal UI does not take ${left.join(', ')}` } : {}) };
}

/** The first message as the terminal UI's initial prompt: its text blocks, joined; undefined when it has none. */
export function promptOf(inputs: readonly { content: readonly { type: string; text?: string }[] }[]): string | undefined {
  const text = inputs
    .flatMap((i) => i.content)
    .filter((c) => c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text!)
    .join('\n\n')
    .trim();
  return text || undefined;
}
