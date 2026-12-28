import { execFileSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { agyCommand, agyModelForEffort } from '../agy-models.js';
import { claudeRoleVariable, defaultProfile, isEffort, permissionModeFor, settingsOverlay, type ClaudeProfile } from '@agents-io/harness-claude-code';
import { DEFAULT_PROFILES, FALLBACK_PROFILE, tomlValue, type CodexProfile } from '@agents-io/harness-codex';
import { nestSettings, runAliasEnv, runEnvValues, type RunSpec } from '@agents-io/protocol';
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
 * isolated posture); with a resolved model's settings file, `--settings` is a private overlay file
 * instead (`settingsOverlay`, its routing env over the instance's settings; in the isolated posture the
 * routing alone), which the pane session removes when it ends; its `mcpServers`, `skills` and `extraArgs` are not given to the terminal UI yet. The effort goes as `--effort` when it is a level Claude Code takes (as the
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
  /** True iff `ANTHROPIC_API_KEY` was explicitly provided by `inst.env` or `modelEnv`, not cleared by `modelUnset`, and non-empty. */
  injectedApiKey?: boolean;
  /** Resolved Claude Code permission mode for launch policy decisions. */
  permissionMode?: string;
  /** What the open asked for that the terminal UI does not take. */
  note?: string;
  /** The private settings overlay written for it (a resolved model's settings file, `settingsOverlay`): its session removes it when it ends. */
  settingsFile?: string;
  /** Directories explicitly passed via `--add-dir` on the launch command line. */
  addDirs?: string[];
}

export interface PaneCommandArgs {
  uuid?: string;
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
  /**
   * A resolved model's command-line settings (its `--settings` file, PL-8), laid over the instance's
   * in a private session file (`settingsOverlay`) in `sessionFiles.dir`, named by `sessionFiles.host` and
   * `.session` alone (`pane-<host>~<binding>.json`: every host's runtime shares the directory; a restarted
   * executor following the terminal UI again writes it where it points).
   */
  modelLaunchArgs?: readonly string[];
  sessionFiles?: { dir: string | undefined; session: string; host?: string };
  instructions?: string;
  disallowedTools?: readonly string[];
  isolatedPosture?: boolean;
  prompt?: string;
  /** Per-session private attachments directory (`--add-dir <attachmentsDir>`). */
  attachmentsDir?: string;
  /** Staged initial image paths for Turn 1 (used by Codex `-i`). */
  imagePaths?: readonly string[];
  /** Reads a secret of `run.env` from this machine's secret store (`HarnessOpenArgs.secret`). */
  secret?: (name: string) => string | undefined;
}

/**
 * Feature `run.settings`: the session's own variables (`run.env`, secrets read here), laid over every
 * other layer, the config directory's too; none in the isolated posture. A secret that cannot be read
 * throws `secret_missing`, naming it, never a value.
 */
function ownEnv(a: PaneCommandArgs): Record<string, string> {
  if (a.isolatedPosture === true || !a.run.env) return {};
  const r = runEnvValues(a.run.env, a.secret);
  if (!r.ok) throw coded('secret_missing', `${r.variable} names the secret ${r.missing}, which this machine's secret store does not have (aio exec secret set ${r.missing})`, { step: 'launch', secret: r.missing, variable: r.variable });
  return r.env;
}

/** The session's own settings (`run.settings`), by dotted key; none in the isolated posture. */
const ownSettings = (a: PaneCommandArgs): Record<string, unknown> => (a.isolatedPosture === true ? {} : (a.run.settings ?? {}));

const coded = (code: string, message: string, detail?: Record<string, unknown>) => Object.assign(new Error(message), { code, ...(detail ? { detail } : {}) });

/**
 * The terminal UI's `--settings`: the instance's own (none in the isolated posture), or with a resolved
 * model's settings file the private overlay (`settingsOverlay`: a path, never its content on the command
 * line); a refusal throws `model_unavailable` naming no value.
 */
function settingsArg(own: string | Record<string, unknown> | undefined, a: PaneCommandArgs, isolated: boolean, sources: readonly string[] | undefined, mine: { settings: Record<string, unknown>; env: Record<string, string> }): { argv: string[]; file?: string } {
  const host = a.sessionFiles?.host;
  // The terminal UI loads the user, project and local settings unless `--setting-sources` (given outside the isolated posture) leaves them out.
  const lowerLayers = isolated || sources === undefined || sources.length > 0;
  const l = settingsOverlay(
    own,
    { launchArgs: a.modelLaunchArgs, unsetEnv: a.modelUnset, env: runAliasEnv(claudeRoleVariable, a.run.aliases), ...(Object.keys(mine.settings).length || Object.keys(mine.env).length ? { session: { settings: nestSettings(mine.settings), env: mine.env } } : {}) },
    { dir: a.sessionFiles?.dir, owner: host !== undefined ? `pane-${host}` : 'pane', session: a.sessionFiles?.session ?? a.uuid ?? 'pane', isolated, stable: true, lowerLayers },
  );
  if (!l.ok) throw coded('model_unavailable', l.message, { step: 'launch', reason: 'settings_overlay' });
  return { argv: l.settings === undefined ? [] : ['--settings', typeof l.settings === 'string' ? l.settings : JSON.stringify(l.settings)], ...(l.file ? { file: l.file } : {}) };
}

function mergeBaseEnv(inst: Instance, base: Readonly<Record<string, string | undefined>>, a: PaneCommandArgs): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined) env[k] = v;
  // The instance's `env` over it; a variable it sets to `null` is removed, as the headless adapter removes it.
  for (const [k, v] of Object.entries(inst.env)) {
    if (v !== undefined) env[k] = v;
    else delete env[k];
  }
  // A resolved model's env over the instance's (feature `models`).
  for (const [k, v] of Object.entries(a.modelEnv ?? {})) env[k] = v;
  return env;
}

/** The launch of a Claude Code instance in a pane; throws `pane_start_failed` (step `launch`) when there is no `claude` to run. */
export function claudePaneCommand(inst: Instance, a: PaneCommandArgs, base: Readonly<Record<string, string | undefined>>): PaneCommand {
  const launch = (inst.launch ?? {}) as { claudePath?: string; configDir?: string; settings?: string | Record<string, unknown>; settingSources?: string[]; plugins?: string[]; additionalDirectories?: string[] };
  const env = mergeBaseEnv(inst, base, a);
  if (launch.configDir) env.CLAUDE_CONFIG_DIR = launch.configDir;
  for (const k of a.modelUnset ?? []) delete env[k];
  // The session's own roles' models (`run.aliases`): over every layer, the settings overlay's too (`settingsArg`).
  Object.assign(env, runAliasEnv(claudeRoleVariable, a.run.aliases));
  // The session's own variables and settings (`run.env`, `run.settings`): over everything, its config directory's too.
  const mine = { settings: ownSettings(a), env: ownEnv(a) };
  Object.assign(env, mine.env);
  const explicitApiKey =
    (Object.prototype.hasOwnProperty.call(inst.env, 'ANTHROPIC_API_KEY') && inst.env.ANTHROPIC_API_KEY !== undefined) ||
    (a.modelEnv !== undefined && Object.prototype.hasOwnProperty.call(a.modelEnv, 'ANTHROPIC_API_KEY') && a.modelEnv.ANTHROPIC_API_KEY !== undefined);
  const injectedApiKey =
    explicitApiKey &&
    !(a.modelUnset ?? []).includes('ANTHROPIC_API_KEY') &&
    typeof env.ANTHROPIC_API_KEY === 'string' &&
    env.ANTHROPIC_API_KEY.trim().length > 0;
  const isolated = a.isolatedPosture === true;
  if (isolated) env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  const configured = launch.claudePath ?? 'claude';
  const file = configured.includes('/') ? configured : findOnPath(configured, env.PATH);
  if (!file) throw coded('pane_start_failed', `no ${configured} on this machine's PATH for ${inst.name}`, { step: 'launch' });
  const raw = (inst.profiles[a.run.profile] as ClaudeProfile | undefined) ?? defaultProfile(a.run.profile);
  const model = a.run.model || undefined;
  // A session's own `permissions.defaultMode` is its permission mode (the flag would otherwise win over the settings).
  const ownMode = typeof mine.settings['permissions.defaultMode'] === 'string' ? (mine.settings['permissions.defaultMode'] as string) : undefined;
  const mode = isolated ? 'default' : a.run.mode === 'plan' ? 'plan' : (ownMode ?? permissionModeFor(raw, model));
  const disallowed = [...new Set([...(raw.disallowedTools ?? []), ...(a.disallowedTools ?? []), ...(isolated ? ISOLATED_DISALLOWED_TOOLS : [])])];
  // The instance's flag-layer settings, setting sources, plugin and extra directories, as the headless
  // adapter gives them (none in the isolated posture); its `"env:NAME"` settings are already in `env`.
  // `<attachmentsDir>` is per-session private dir containing only this session's staged attachments, so
  // it is always passed via `--add-dir` (including in isolated posture) to avoid outside-workspace prompts.
  const instanceDirs = isolated ? [] : [...new Set([...(launch.additionalDirectories ?? []), ...((raw as { additionalDirectories?: string[] }).additionalDirectories ?? [])])];
  const dirs = a.attachmentsDir ? [...new Set([...instanceDirs, a.attachmentsDir])] : instanceDirs;
  // Last: it may write the overlay, and nothing after it throws.
  const settings = settingsArg(launch.settings, a, isolated, launch.settingSources, mine);
  const layered = isolated
    ? [...settings.argv, ...dirs.flatMap((d) => ['--add-dir', d])]
    : [
        ...settings.argv,
        ...(launch.settingSources ? ['--setting-sources', launch.settingSources.join(',')] : []),
        ...(launch.plugins ?? []).flatMap((p) => ['--plugin-dir', p]),
        ...dirs.flatMap((d) => ['--add-dir', d]),
      ];
  const uuid = a.uuid;
  if (!uuid) throw coded('pane_start_failed', 'claude-code pane launch requires a session uuid', { step: 'launch' });
  const argv = [
    file,
    a.resume ? '--resume' : '--session-id',
    uuid,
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
  return {
    argv,
    env,
    unset: [...new Set([...PARENT_SESSION_ENV, ...(a.modelUnset ?? [])])],
    injectedApiKey,
    permissionMode: mode,
    ...(left.length ? { note: `the terminal UI does not take ${left.join(', ')}` } : {}),
    ...(settings.file ? { settingsFile: settings.file } : {}),
    ...(dirs.length ? { addDirs: dirs } : {}),
  };
}

/**
 * Whether a codex binary takes `--no-daemon` (codex-cli 0.174 and later), read once per binary (its real
 * path, size and change time) from its own `--help`. A codex-cli 0.177 TUI attaches to the shared
 * `codex app-server --managed-daemon` of its home (a 0.175 TUI beside the same running daemon still ran its
 * own server): that daemon, not the TUI, holds the rollout, and it runs the SessionStart hooks in its own
 * environment (no `HERDR_PANE_ID`, not under the TUI's pid). Neither a pane's process proof nor herdr can
 * then tell which conversation the TUI in a pane holds, so a launched Codex pane never became ready. A TUI
 * the executor launches runs its own server (`--no-daemon`): it holds its rollout and runs its hooks under
 * its own pid, in its pane's environment. A binary that cannot be asked (it fails, or takes longer than a
 * few seconds) is not given the flag, and is asked again at the next launch.
 */
const noDaemonByBinary = new Map<string, boolean>();
export function codexTakesNoDaemon(file: string, env: Readonly<Record<string, string | undefined>>): boolean {
  let key: string;
  try {
    const real = realpathSync(file);
    const st = statSync(real);
    key = `${real}\0${st.size}\0${st.mtimeMs}\0${st.ctimeMs}`;
  } catch {
    return false;
  }
  const known = noDaemonByBinary.get(key);
  if (known !== undefined) return known;
  let help: string;
  try {
    const clean = Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined));
    help = execFileSync(file, ['--help'], { encoding: 'utf8', env: clean, timeout: 5000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1024 * 1024 });
  } catch {
    return false;
  }
  const takes = /(^|\s)--no-daemon(\s|$)/m.test(help);
  noDaemonByBinary.set(key, takes);
  return takes;
}

/** The launch of a Codex instance in a pane; throws `pane_start_failed` (step `launch`) when `codex` is missing. */
export function codexPaneCommand(inst: Instance, a: PaneCommandArgs, base: Readonly<Record<string, string | undefined>>): PaneCommand {
  const launch = (inst.launch ?? {}) as { bin?: string; codexHome?: string; config?: Record<string, unknown>; enable?: string[]; disable?: string[] };
  const env = mergeBaseEnv(inst, base, a);
  if (launch.codexHome) env.CODEX_HOME = launch.codexHome;
  for (const k of a.modelUnset ?? []) delete env[k];
  // The session's own variables and settings (`run.env`, `run.settings`): over everything, its CODEX_HOME too.
  Object.assign(env, ownEnv(a));
  const mine = ownSettings(a);
  const configured = launch.bin ?? 'codex';
  const file = configured.includes('/') ? configured : findOnPath(configured, env.PATH);
  if (!file) throw coded('pane_start_failed', `no ${configured} on this machine's PATH for ${inst.name}`, { step: 'launch' });

  const isolated = a.isolatedPosture === true;
  const raw = (inst.profiles[a.run.profile] as CodexProfile | undefined) ?? DEFAULT_PROFILES[a.run.profile] ?? FALLBACK_PROFILE;
  const rawSandbox =
    raw.sandbox ??
    (raw.sandboxPolicy?.type === 'dangerFullAccess'
      ? 'danger-full-access'
      : raw.sandboxPolicy?.type === 'readOnly'
        ? 'read-only'
        : raw.sandboxPolicy?.type === 'workspaceWrite'
          ? 'workspace-write'
          : 'workspace-write');
  const isBypassProfile = raw.approvalPolicy === 'never' && rawSandbox === 'danger-full-access';
  const isPlan = a.run.mode === 'plan';
  // Clamp `-a` strictly to `'on-request' | 'never'` (Codex CLI does not take `'untrusted'` / `'on-failure'` as `-a` values).
  const clampedApproval: 'on-request' | 'never' = isolated ? 'on-request' : raw.approvalPolicy === 'never' ? 'never' : 'on-request';
  const effectiveSandbox = isolated || isPlan ? 'read-only' : rawSandbox;
  const useBypassFlag = !isolated && !isPlan && isBypassProfile;

  const opts: string[] = [];
  if (a.run.model) opts.push('-m', a.run.model);
  if (a.run.effort) opts.push('-c', `model_reasoning_effort=${JSON.stringify(a.run.effort)}`);
  // A session's own approval policy or sandbox goes as its `-c` below: the profile's flag would otherwise win over it.
  const ownApproval = !isolated && !isPlan && mine.approval_policy !== undefined;
  const ownSandbox = !isolated && !isPlan && mine.sandbox_mode !== undefined;
  if (useBypassFlag && !ownApproval && !ownSandbox) {
    opts.push('--dangerously-bypass-approvals-and-sandbox');
  } else {
    if (!ownApproval) opts.push('-a', useBypassFlag ? 'never' : clampedApproval);
    if (!ownSandbox) opts.push('-s', useBypassFlag ? 'danger-full-access' : effectiveSandbox);
  }
  for (const [k, v] of Object.entries(launch.config ?? {})) {
    opts.push('-c', `${k}=${tomlValue(v, `config.${k}`)}`);
  }
  // The session's own settings, after the instance's (a later `-c` wins). Values are on the command line, as the instance's are:
  // a credential goes as a variable (`run.env`, a secret by reference) and a setting names it.
  for (const [k, v] of Object.entries(mine)) {
    if (isPlan && (k === 'sandbox_mode' || k === 'approval_policy')) continue;
    opts.push('-c', `${k}=${tomlValue(v, `settings.${k}`)}`);
  }
  for (const feat of launch.enable ?? []) opts.push('--enable', feat);
  for (const feat of launch.disable ?? []) opts.push('--disable', feat);
  // Codex 0.180+ refuses `--add-dir` on `codex resume` ("Cannot confirm --add-dir in the current workspace before resuming")
  // and exits immediately; staged attachments are read-only inputs and do not require a writable root on resume.
  const passAttachDir = Boolean(a.attachmentsDir && !a.resume);
  if (passAttachDir) opts.push('--add-dir', a.attachmentsDir!);
  if (a.instructions) opts.push('-c', `developer_instructions=${JSON.stringify(a.instructions)}`);
  for (const imgPath of a.imagePaths ?? []) opts.push('-i', imgPath);
  if (a.modelLaunchArgs?.length) opts.push(...a.modelLaunchArgs);
  // Its own app-server, not the shared daemon (`codexTakesNoDaemon`); unless its launch already names a server (`--remote`).
  if (!opts.some((o) => o === '--no-daemon' || o === '--remote' || o.startsWith('--remote=')) && codexTakesNoDaemon(file, env)) opts.unshift('--no-daemon');

  let argv: string[];
  if (a.resume) {
    if (!a.uuid) throw coded('pane_start_failed', 'codex resume requires a native session id', { step: 'launch' });
    argv = [file, 'resume', ...opts, '--', a.uuid, ...(a.prompt ? [a.prompt] : [])];
  } else {
    argv = [file, ...opts, ...(a.prompt ? ['--', a.prompt] : [])];
  }

  const notes: string[] = [];
  if (isPlan) notes.push('Codex terminal mode does not have a native plan flag');
  return {
    argv,
    env,
    unset: [...new Set(a.modelUnset ?? [])],
    permissionMode: useBypassFlag && (!ownApproval || mine.approval_policy === 'never') && (!ownSandbox || mine.sandbox_mode === 'danger-full-access')
      ? 'bypass'
      : ownApproval ? String(mine.approval_policy) : clampedApproval,
    ...(notes.length ? { note: notes.join('; ') } : {}),
    ...(passAttachDir ? { addDirs: [a.attachmentsDir!] } : {}),
  };
}

const AGY_MODES = new Set(['accept-edits', 'auto', 'plan']);

/** Resolve the interactive terminal flavor of an ACP instance (`'agy'` or undefined). */
export function resolveAcpFlavor(inst: Instance): 'agy' | undefined {
  return agyCommand(inst.launch) ? 'agy' : undefined;
}

/** The launch of an ACP (`agy` flavor) instance in a pane; throws `pane_start_failed` when binary is missing. */
export function acpPaneCommand(inst: Instance, a: PaneCommandArgs, base: Readonly<Record<string, string | undefined>>): PaneCommand {
  if (resolveAcpFlavor(inst) !== 'agy') {
    const cmd = ((inst.launch as { command?: string } | undefined)?.command) ?? inst.name;
    throw coded('pane_unsupported', `ACP server ${cmd} has no interactive terminal UI; runs headless`, { reason: 'kind', kind: inst.kind });
  }
  if (a.modelLaunchArgs?.length) {
    throw coded('model_unavailable', 'ACP terminal UI does not support resolved model launch arguments', { step: 'launch', reason: 'model_launch_args' });
  }
  const launch = (inst.launch ?? {}) as { command?: string; args?: string[]; flavor?: string };
  const env = mergeBaseEnv(inst, base, a);
  for (const k of a.modelUnset ?? []) delete env[k];
  // The session's own variables (`run.env`): over everything.
  Object.assign(env, ownEnv(a));
  const mine = ownSettings(a);
  const configured = launch.command ?? 'agy';
  const file = configured.includes('/') ? configured : findOnPath(configured, env.PATH);
  if (!file) throw coded('pane_start_failed', `no ${configured} on this machine's PATH for ${inst.name}`, { step: 'launch' });

  const baseArgs = (launch.args ?? [])[0] === 'acp' ? (launch.args ?? []).slice(1) : [...(launch.args ?? [])];
  const isolated = a.isolatedPosture === true;
  const raw = inst.profiles[a.run.profile] as { mode?: unknown } | undefined;
  const profileMode = typeof raw?.mode === 'string' && AGY_MODES.has(raw.mode) ? raw.mode : undefined;
  const notes: string[] = [];

  const argv: string[] = [file, ...baseArgs];
  if (a.resume && a.uuid) argv.push('--conversation', a.uuid);
  if (a.run.model) argv.push('--model', isEffort(a.run.effort) ? agyModelForEffort(a.run.model) : a.run.model);
  if (a.run.effort) {
    if (isEffort(a.run.effort)) argv.push('--effort', a.run.effort);
    else notes.push(`the terminal UI does not take effort ${a.run.effort}`);
  }
  if (isolated) {
    argv.push('--sandbox');
  } else if (a.run.mode === 'plan') {
    argv.push('--mode', 'plan');
  } else {
    if (profileMode) argv.push('--mode', profileMode);
    if (a.run.profile === 'bypass') argv.push('--dangerously-skip-permissions');
  }
  if (a.attachmentsDir) argv.push('--add-dir', a.attachmentsDir);
  // The session's own settings: agy's `--settings` (settings.json keys for this session only, never saved).
  if (Object.keys(mine).length) argv.push('--settings', JSON.stringify(nestSettings(mine)));
  if (a.prompt) argv.push('--prompt-interactive', a.prompt);
  if (a.instructions) notes.push('agy interactive CLI does not support --append-system-prompt');

  return {
    argv,
    env,
    unset: [...new Set(a.modelUnset ?? [])],
    ...(notes.length ? { note: notes.join('; ') } : {}),
    ...(a.attachmentsDir ? { addDirs: [a.attachmentsDir] } : {}),
  };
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
