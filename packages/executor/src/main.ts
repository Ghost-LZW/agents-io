#!/usr/bin/env node
import { accessSync, constants as fsConstants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { basename, delimiter, dirname, join as joinPath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
// What every start needs, and no more: a command loads the rest when it runs (`await import`), so a
// small one (`aio whoami`, `aio tell`, `version`) starts without the harnesses, the config's schemas
// or the protocol's (`@agents-io/protocol/lite`).
import {
  discoverRunningExecutors,
  findRunningExecutorForState,
  flushAndExit,
  formatAmbiguousExecutorsMessage,
  installStdioEpipeGuard,
  runSecretCli,
} from '@agents-io/protocol/lite';
import type { SkillOpResult, SkillCliAction } from '@agents-io/protocol';
import { AIO_LAUNCHED_AS_ENV } from './aio-link.js';
import type { ExecLog } from './bindings.js';
import type { RunningExecutor } from './executor.js';
import { LockError } from './lock.js';
import { defaultConfigPath, defaultSlotsDir, defaultStateDir, tokenPath } from './paths.js';
import { REACH_CLI_COMMANDS, runReachCli } from './reach-cli.js';

/*
 * aio-exec: drives harnesses on this machine for a session host elsewhere (docs/design/host-executor).
 *
 *   aio-exec join <invite link> [--no-run]   join a host (the owner approves with one tap), then run
 *   aio-exec run                             serve the hosts this machine joined
 *   aio-exec status                          which hosts, and whether this machine has their token
 *   aio-exec observe [--follow <ref>] [--json]  the terminal agents started by hand here, and the
 *                                            parsed events of one (docs/design/observe-only §8.1)
 *   aio-exec pane default [pane|headless]    what a create that names this machine and says no pane
 *                                            gets (docs/design/session-placement §5.3): show, or set
 *   aio-exec models [set --list "<cmd>" --resolve "<cmd>" [--timeout <ms>] | clear]
 *                                            this machine's model resolver (docs/design/session-placement
 *                                            §2.3): show, set or remove the commands
 *   aio-exec panes clean [--dry-run]         with no executor running here: close the herdr tabs its
 *                                            journals say it opened whose agent ended (§5.7)
 *   aio-exec pane-launch --socket <path> <id>  internal: the launcher the executor types into a new
 *                                            herdr tab (docs/design/session-placement §5.2 step 4)
 *
 * Common: --state <dir> (default $XDG_STATE_HOME/aio-exec), --config <file> (default
 * $XDG_CONFIG_HOME/aio-exec/config.json), --verbose.
 *
 * Users never run aio-exec by name: they run `aio exec <op> …`. With the daemon installed, its `aio`
 * hands over to this program (packages/daemon/src/exec.ts). On a machine with only the executor, `aio`
 * is a link to this program, and invoked as `aio` it answers `aio exec …` itself (`invokedAsAio`,
 * `aioLauncher`), with no daemon package. The package has no `aio` bin, which would clash with the
 * daemon's where both are installed: the install makes the link (packages/daemon/README.md,
 * "Executors"), to this file (dist/main.js), not to a shell shim of `aio-exec` (the name is lost
 * through it), and only where no `aio` is on PATH yet: a link ahead of the daemon's `aio` would hide
 * it (the launcher then names the hidden one, `shadowedAio`). A symbolic link serves the Node program;
 * for a compiled single-file binary make a hard link in the same directory, since such a binary may
 * only see its resolved path through a symbolic one.
 */

/** The name the usage lines give: `aio exec` when reached through `aio` (the daemon sets it), else aio-exec. */
export const EXEC_PROG_ENV = 'AIO_EXEC_PROG';

const usage = (prog: string) => `usage: ${prog} join <invite link> [--no-run] | run | keep [--slots-dir <dir>] [--seed <dir>] [--link] [--probation <dur>] | version [--json] | check [--json] | update <source> [--sha256 <hex>] [--force] [--retry] [--wait] [--wait-probation] [--slots-dir <dir>] [--json] | reload [--wait] [--wait-probation] [--probation <dur>] [--timeout <dur>] [--slots-dir <dir>] [--json] | rollback [--wait] [--wait-probation] [--slots-dir <dir>] [--json] | keeper-reload [--slots-dir <dir>] [--json] | status [--slots-dir <dir>] [--json] | observe [--follow <ref>] [--json] | codex-app (start | status) [--json] | pane (default [pane|headless] | startup-policy [set [--trust ask|auto|clear] [--cosmetic ask|auto|clear] [--bypass-warning ask|auto|clear] [--api-key ask|auto|clear] [--hooks ask|auto|clear] [--trust-root <path> ...] [--clear-trust-roots] | clear]) [--json] | models [set --list "<cmd>" --resolve "<cmd>" [--timeout <ms>] | clear] [--json] | panes clean [--dry-run] [--json] | secret (set <name> [--json] | list [--json] | rm <name> [--json]) [--dir <path>] | skill (install | status | remove) [--dir <path>] [--json]   [--state <dir>] [--config <file>] [--verbose]
exit codes: 0 done, 1 failed (no executor config here: ${prog} join first), 2 usage, 65 refused, 69 no keeper, 75 busy / executor runs here, 124 timeout`;

const JSON_COMMANDS = new Set(['codex-app', 'observe', 'status', 'pane', 'models', 'panes', 'version', 'check', 'update', 'reload', 'rollback', 'keeper-reload', 'secret', 'skill']);
const TIMEOUT_COMMANDS = new Set(['models', 'update', 'reload', 'rollback', 'keeper-reload']);
const SLOTS_COMMANDS = new Set(['keep', 'status', 'update', 'reload', 'rollback', 'keeper-reload']);
const WAIT_COMMANDS = new Set(['update', 'reload', 'rollback']);
const LINK_COMMANDS = new Set(['keep', 'update']);
const PROBATION_COMMANDS = new Set(['keep', 'update', 'reload']);
const NO_EXTRA_POSITIONAL_COMMANDS = new Set(['version', 'check', 'keep', 'reload', 'rollback', 'keeper-reload', 'observe', 'status', 'run']);

export async function main(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, prog = 'aio-exec'): Promise<number> {
  if (argv[0] === 'hold-daemon') {
    const { runHoldDaemonCli } = await import('@agents-io/harness-claude-code');
    return runHoldDaemonCli(argv.slice(1));
  }
  if (argv[0] === 'codex-own-guard') {
    const { runOwnGuardCli } = await import('@agents-io/harness-codex');
    return runOwnGuardCli(argv.slice(1));
  }
  const USAGE = usage(prog);
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        state: { type: 'string' },
        config: { type: 'string' },
        'slots-dir': { type: 'string' },
        seed: { type: 'string' },
        link: { type: 'boolean' },
        probation: { type: 'string' },
        sha256: { type: 'string' },
        force: { type: 'boolean' },
        retry: { type: 'boolean' },
        wait: { type: 'boolean' },
        'wait-probation': { type: 'boolean' },
        'no-run': { type: 'boolean' },
        verbose: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        follow: { type: 'string' },
        json: { type: 'boolean' },
        socket: { type: 'string' },
        list: { type: 'string' },
        resolve: { type: 'string' },
        timeout: { type: 'string' },
        'dry-run': { type: 'boolean' },
        dir: { type: 'string' },
        trust: { type: 'string' },
        cosmetic: { type: 'string' },
        'bypass-warning': { type: 'string' },
        'api-key': { type: 'string' },
        hooks: { type: 'string' },
        'trust-root': { type: 'string', multiple: true },
        'clear-trust-roots': { type: 'boolean' },
      },
    });
  } catch (e) {
    process.stderr.write(`${prog}: ${e instanceof Error ? e.message : String(e)}\n${USAGE}\n`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [cmd, ...rest] = positionals;
  if (cmd === 'pane-launch') {
    // The launcher in a new herdr tab: it reaches the executor's socket, then becomes the agent (or says why not, and waits for Enter).
    const { paneLaunch } = await import('./pane/launch.js');
    if (!values.socket || rest.length !== 1) return (process.stderr.write(`usage: ${prog} pane-launch --socket <path> <launch id>\n`), 2);
    return paneLaunch({ socket: values.socket, id: rest[0]! });
  }
  const stateDir = values.state ?? defaultStateDir(env);
  if (cmd === 'secret') {
    const unsupported = ([
      'follow',
      'dry-run',
      'list',
      'resolve',
      'timeout',
      'no-run',
      'config',
      'socket',
      'verbose',
      'slots-dir',
      'seed',
      'link',
      'probation',
      'sha256',
      'force',
      'retry',
      'wait',
      'wait-probation',
      'trust',
      'cosmetic',
      'bypass-warning',
      'api-key',
      'hooks',
      'trust-root',
      'clear-trust-roots',
    ] as const).find((flag) => values[flag] !== undefined);
    if (unsupported) {
      process.stderr.write(`${prog} secret: unsupported option --${unsupported}\n${USAGE}\n`);
      return 2;
    }
    const secretArgv = [
      ...rest,
      ...(values.dir !== undefined ? ['--dir', values.dir] : []),
      ...(values.json ? ['--json'] : []),
      ...(values.help ? ['--help'] : []),
    ];
    return runSecretCli(secretArgv, { stateDir, env });
  }
  if (cmd === 'skill') {
    const unsupported = ([
      'follow',
      'dry-run',
      'list',
      'resolve',
      'timeout',
      'no-run',
      'socket',
      'verbose',
      'slots-dir',
      'seed',
      'link',
      'probation',
      'sha256',
      'force',
      'retry',
      'wait',
      'wait-probation',
      'trust',
      'cosmetic',
      'bypass-warning',
      'api-key',
      'hooks',
      'trust-root',
      'clear-trust-roots',
    ] as const).find((flag) => values[flag] !== undefined);
    if (unsupported) {
      process.stderr.write(`${prog} skill: unsupported option --${unsupported}\n${USAGE}\n`);
      return 2;
    }
    const skillArgv = [
      ...rest,
      ...(values.dir !== undefined ? ['--dir', values.dir] : []),
      ...(values.config !== undefined ? ['--config', values.config] : []),
      ...(values.state !== undefined ? ['--state', values.state] : []),
      ...(values.json ? ['--json'] : []),
      ...(values.help ? ['--help'] : []),
    ];
    return runExecutorSkillCommand(skillArgv, env);
  }
  if (values.help || !cmd) {
    process.stdout.write(USAGE + '\n');
    return cmd || values.help ? 0 : 2;
  }
  if (values.dir !== undefined) return (process.stderr.write(`${prog}: --dir is an option of secret and skill\n${USAGE}\n`), 2);
  if (values.socket !== undefined) return (process.stderr.write(`${prog}: --socket is an option of pane-launch\n${USAGE}\n`), 2);
  if (cmd !== 'observe' && values.follow !== undefined) return (process.stderr.write(`${prog}: --follow is an option of observe\n${USAGE}\n`), 2);
  if (values.json && !JSON_COMMANDS.has(cmd)) return (process.stderr.write(`${prog}: --json is an option of codex-app, observe, status, pane, models, panes clean, secret, skill (and version, check, update, reload, rollback, keeper-reload)\n${USAGE}\n`), 2);
  if (cmd !== 'pane' && (values.trust !== undefined || values.cosmetic !== undefined || values['bypass-warning'] !== undefined || values['api-key'] !== undefined || values.hooks !== undefined || values['trust-root'] !== undefined || values['clear-trust-roots'])) return (process.stderr.write(`${prog}: --trust, --cosmetic, --bypass-warning, --api-key, --hooks, --trust-root and --clear-trust-roots are options of pane startup-policy\n${USAGE}\n`), 2);
  if (cmd !== 'models' && (values.list !== undefined || values.resolve !== undefined)) return (process.stderr.write(`${prog}: --list and --resolve are options of models set\n${USAGE}\n`), 2);
  if (!TIMEOUT_COMMANDS.has(cmd) && values.timeout !== undefined) return (process.stderr.write(`${prog}: --timeout is an option of models set, update, reload, rollback, or keeper-reload\n${USAGE}\n`), 2);
  if (!SLOTS_COMMANDS.has(cmd) && values['slots-dir'] !== undefined) return (process.stderr.write(`${prog}: --slots-dir is an option of keep, status, update, reload, rollback, or keeper-reload\n${USAGE}\n`), 2);
  if (!WAIT_COMMANDS.has(cmd) && (values.wait || values['wait-probation'])) return (process.stderr.write(`${prog}: --wait and --wait-probation are options of update, reload, and rollback\n${USAGE}\n`), 2);
  if (cmd !== 'panes' && values['dry-run']) return (process.stderr.write(`${prog}: --dry-run is an option of panes clean\n${USAGE}\n`), 2);
  if (cmd !== 'keep' && values.seed !== undefined) return (process.stderr.write(`${prog}: --seed is an option of keep\n${USAGE}\n`), 2);
  if (!LINK_COMMANDS.has(cmd) && values.link) return (process.stderr.write(`${prog}: --link is an option of keep and update\n${USAGE}\n`), 2);
  if (!PROBATION_COMMANDS.has(cmd) && values.probation !== undefined) return (process.stderr.write(`${prog}: --probation is an option of keep, update, and reload\n${USAGE}\n`), 2);
  if (cmd !== 'update' && (values.sha256 !== undefined || values.force || values.retry)) return (process.stderr.write(`${prog}: --sha256, --force and --retry are options of update\n${USAGE}\n`), 2);
  if (cmd !== 'join' && values['no-run']) return (process.stderr.write(`${prog}: --no-run is an option of join\n${USAGE}\n`), 2);
  if (NO_EXTRA_POSITIONAL_COMMANDS.has(cmd) && rest.length > 0) {
    const extraMsg = cmd === 'observe' ? `unexpected "${rest[0]}" (follow one with --follow <ref>)` : `unexpected argument ${JSON.stringify(rest[0])}`;
    return (process.stderr.write(`${prog} ${cmd}: ${extraMsg}\n`), 2);
  }
  if ((cmd === 'update' || cmd === 'join') && rest.length > 1) {
    return (process.stderr.write(`${prog} ${cmd}: unexpected argument ${JSON.stringify(rest[1])}\n`), 2);
  }
  const configPath = values.config ?? defaultConfigPath(env);
  const log: ExecLog = (level, msg) => {
    if (level === 'debug' && !values.verbose) return;
    process.stderr.write(`${prog} ${level}: ${msg}\n`);
  };

  if (cmd === 'codex-app') {
    const { codexAppCommand } = await import('./codex-app-cli.js');
    return codexAppCommand(rest, env, values.json === true, prog);
  }
  if (cmd === 'version') {
    const { runVersionCommand } = await import('./keep.js');
    return runVersionCommand({ json: values.json === true, env, prog });
  }
  if (cmd === 'check') {
    const { runCheckCommand } = await import('./keep.js');
    return runCheckCommand({ configPath, stateDir, json: values.json === true, env, prog });
  }
  if (cmd === 'keep') {
    const { runKeepCommand } = await import('./keep.js');
    return runKeepCommand({
      ...(values['slots-dir'] !== undefined ? { slotsDir: values['slots-dir'] } : {}),
      stateDir,
      configPath,
      ...(values.seed !== undefined ? { seedDir: values.seed } : {}),
      ...(values.link ? { link: true } : {}),
      ...(values.probation !== undefined ? { probation: values.probation } : {}),
      ...(values.verbose ? { verbose: true } : {}),
      env,
      prog,
    });
  }
  let effectiveStateDir = stateDir;
  let effectiveConfigPath = configPath;
  let effectiveSlotsDir = values['slots-dir'];
  if (
    (cmd === 'status' || cmd === 'update' || cmd === 'rollback' || cmd === 'keeper-reload') &&
    values.state === undefined &&
    !env.AIO_EXEC_STATE?.trim() &&
    values['slots-dir'] === undefined
  ) {
    const discovered = discoverRunningExecutors(env);
    if (discovered.kind === 'ambiguous') {
      const msg = formatAmbiguousExecutorsMessage(discovered.entries, 'pass --state <dir> or --slots-dir <dir>');
      if (values.json) {
        process.stdout.write(JSON.stringify({ ok: false, code: 'ambiguous_executor', error: msg }, null, 2) + '\n');
      } else {
        process.stderr.write(`${prog} ${cmd}: ${msg}\n`);
      }
      return 69;
    }
    if (discovered.kind === 'single') {
      effectiveStateDir = discovered.entry.stateDir;
      if (discovered.entry.slotsDir) effectiveSlotsDir = discovered.entry.slotsDir;
      if (values.config === undefined && !env.AIO_EXEC_CONFIG?.trim() && discovered.entry.configPath) {
        effectiveConfigPath = discovered.entry.configPath;
      }
    }
  }

  if (cmd === 'update') {
    const { runUpdateCommand } = await import('./keep.js');
    return runUpdateCommand({
      ...(rest[0] !== undefined ? { source: rest[0] } : {}),
      ...(values.sha256 !== undefined ? { sha256: values.sha256 } : {}),
      ...(values.force ? { force: true } : {}),
      ...(values.retry ? { retry: true } : {}),
      ...(values.wait ? { wait: true } : {}),
      ...(values['wait-probation'] ? { waitProbation: true } : {}),
      ...(values.link ? { link: true } : {}),
      ...(values.probation !== undefined ? { probation: values.probation } : {}),
      ...(values.timeout !== undefined ? { timeout: values.timeout } : {}),
      ...(effectiveSlotsDir !== undefined ? { slotsDir: effectiveSlotsDir } : {}),
      stateDir: effectiveStateDir,
      json: values.json === true,
      prog,
    });
  }
  if (cmd === 'reload') {
    const { runReloadCommand } = await import('./keep.js');
    return runReloadCommand({
      ...(values.wait ? { wait: true } : {}),
      ...(values['wait-probation'] ? { waitProbation: true } : {}),
      ...(values.probation !== undefined ? { probation: values.probation } : {}),
      ...(values.timeout !== undefined ? { timeout: values.timeout } : {}),
      ...(values['slots-dir'] !== undefined ? { slotsDir: values['slots-dir'] } : {}),
      stateDir,
      json: values.json === true,
      prog,
    });
  }
  if (cmd === 'rollback') {
    const { runRollbackCommand } = await import('./keep.js');
    return runRollbackCommand({
      ...(values.wait ? { wait: true } : {}),
      ...(values['wait-probation'] ? { waitProbation: true } : {}),
      ...(values.timeout !== undefined ? { timeout: values.timeout } : {}),
      ...(effectiveSlotsDir !== undefined ? { slotsDir: effectiveSlotsDir } : {}),
      stateDir: effectiveStateDir,
      json: values.json === true,
      prog,
    });
  }
  if (cmd === 'keeper-reload') {
    const { runKeeperReloadCommand } = await import('./keep.js');
    return runKeeperReloadCommand({
      ...(values.timeout !== undefined ? { timeout: values.timeout } : {}),
      ...(effectiveSlotsDir !== undefined ? { slotsDir: effectiveSlotsDir } : {}),
      stateDir: effectiveStateDir,
      json: values.json === true,
      prog,
    });
  }

  if (cmd === 'join') {
    const link = rest[0];
    if (!link) return (process.stderr.write(USAGE + '\n'), 2);
    const { join, JoinError } = await import('./join.js');
    let joined;
    try {
      joined = await join(link, { stateDir, configPath, log });
    } catch (e) {
      if (e instanceof JoinError) return (log('error', e.message), 1);
      throw e;
    }
    try {
      const { collectExecutorSkillOptions } = await import('./agent-tools.js');
      const { hasCurrentSkill } = await import('@agents-io/protocol');
      const skillOpts = await collectExecutorSkillOptions({ configPath, env });
      if (!hasCurrentSkill(skillOpts)) {
        log('info', 'tip: run `aio skill install` so hand-opened agents know how to reach other sessions');
      }
    } catch {
      // Best-effort hint only.
    }
    if (values['no-run']) return 0;
    try {
      return await serve(stateDir, configPath, log, env);
    } catch (e) {
      // The executor already runs here: it reads the token at its next connection; a host it did not serve needs a restart.
      if (!(e instanceof LockError)) throw e;
      log('info', `joined; the executor already running here${e.pid ? ` (pid ${e.pid})` : ''} uses the new token at its next connection${joined.already ? '' : ', or restart it if it did not serve this host before'}`);
      return 0;
    }
  }
  if (cmd === 'run') {
    if (env.AIO_KEEPER_CONTROL === '1') {
      const { serveUnderKeeper } = await import('./serve-keeper.js');
      const hooks = observeTestHooks(env);
      return serveUnderKeeper({ stateDir, configPath, log, env, ...(hooks ? { observe: hooks } : {}) });
    }
    return serve(stateDir, configPath, log, env);
  }
  if (cmd === 'pane') return paneCommand(prog, configPath, rest, values);
  if (cmd === 'panes') return panesCommand(prog, stateDir, configPath, rest, values['dry-run'] === true, values.json === true);
  if (cmd === 'models') return modelsCommand(prog, configPath, rest, values);
  if (cmd === 'observe') {
    // Loaded here: `run` never loads the observer, `observe` never connects anywhere.
    const { observeCommand } = await import('./observe/cli.js');
    const stop = new AbortController();
    process.once('SIGINT', () => stop.abort());
    return observeCommand({ configPath, signal: stop.signal, ...(values.follow !== undefined ? { follow: values.follow } : {}), ...(values.json ? { json: true } : {}) });
  }
  if (cmd === 'status') {
    const explicitSlotsDir = values['slots-dir'];
    const slotsDir = effectiveSlotsDir ?? defaultSlotsDir(effectiveStateDir);
    const { formatHumanKeeperStatus, queryKeeperStatus } = await import('./keep.js');
    const keeperRes = await queryKeeperStatus(slotsDir);
    if (explicitSlotsDir && !keeperRes.ok) {
      if (values.json) {
        process.stdout.write(JSON.stringify({ ok: false, code: keeperRes.err.code, error: keeperRes.err.message, ...(keeperRes.err.hint ? { hint: keeperRes.err.hint } : {}) }, null, 2) + '\n');
      } else {
        process.stderr.write(`${prog} status: ${keeperRes.err.message}\n`);
        if (keeperRes.err.hint) process.stderr.write(`hint: ${keeperRes.err.hint}\n`);
      }
      return keeperRes.err.exitCode;
    }

    const { inspectAioOnPath } = await import('./aio-link.js');
    const { collectExecutorSkillOptions } = await import('./agent-tools.js');
    const { readConfigFile } = await import('./config.js');
    const { statusSkill } = await import('@agents-io/protocol');
    const aio = inspectAioOnPath({ stateDir: effectiveStateDir, env });
    // Where the aio skill is for the agents here (the executor installs it at each start; read only).
    let skill: SkillOpResult | { error: string };
    try {
      skill = statusSkill(await collectExecutorSkillOptions({ configPath: effectiveConfigPath, env, stateDir: effectiveStateDir }));
    } catch (e) {
      skill = { error: e instanceof Error ? e.message : String(e) };
    }
    const skillLine = 'error' in skill ? `aio skill: ${skill.error}\n` : skill.targets.map((t) => `aio skill: ${t.state}  ${t.path}${t.note ? ` (${t.note})` : ''}\n`).join('');
    const hasConfig = existsSync(effectiveConfigPath);
    const cfg = hasConfig ? readConfigFile(effectiveConfigPath) : undefined;
    const hosts = cfg ? Object.entries(cfg.hosts).map(([id, { url }]) => ({ id, url, token: existsSync(tokenPath(effectiveStateDir, id)) })) : [];
    const harnesses = cfg ? Object.keys(cfg.harnesses) : [];
    // Each host's skill set as installed here (feature `skills`; the executor installs it at each start and when the host sends another).
    const { readCachedSkillSet } = await import('./skill-sets.js');
    const { formatSkillSetReport, shortSkillSetVersion } = await import('@agents-io/protocol');
    const skillSets = hosts.flatMap((h) => {
      const c = readCachedSkillSet(effectiveStateDir, h.id);
      return c ? [{ host: h.id, version: c.version, skills: c.skills.map((x) => x.name), ...(c.report ? { report: c.report } : {}) }] : [];
    });
    const skillSetLines = skillSets
      .map(
        (x) =>
          `skill set of ${x.host}: ${shortSkillSetVersion(x.version)} (${x.skills.length} skill${x.skills.length === 1 ? '' : 's'}) ${x.report ? formatSkillSetReport(x.report) : 'not installed yet'}\n` +
          (x.report?.targets ?? [])
            .filter((t) => t.state === 'conflict' || t.state === 'modified' || t.state === 'unsafe' || t.state === 'failed')
            .map((t) => `  ${t.state}  ${t.path}${t.note ? ` (${t.note})` : ''}\n`)
            .join(''),
      )
      .join('');

    if (keeperRes.ok) {
      if (values.json) {
        process.stdout.write(
          JSON.stringify(
            {
              ...keeperRes.status,
              ...(hasConfig ? { config: effectiveConfigPath, joined: true, hosts, harnesses } : {}),
              aio,
              skill,
              skillSets,
            },
            null,
            2,
          ) + '\n',
        );
        return 0;
      }
      if (hasConfig) {
        for (const h of hosts) process.stdout.write(`${h.id}  ${h.url}  token: ${h.token ? 'yes' : 'missing (join again)'}\n`);
        process.stdout.write(`harnesses: ${harnesses.join(', ') || 'none'}\n`);
      }
      process.stdout.write(formatHumanKeeperStatus(keeperRes.status) + '\n');
      const aioReachNote = aio.reachesExecutor
        ? 'reaches this executor'
        : `does not reach this executor${aio.reason ? `: ${aio.reason}` : ''}`;
      process.stdout.write(`aio: ${aio.path ?? 'none'} (${aio.kind}, ${aioReachNote})\n${skillLine}${skillSetLines}`);
      return 0;
    }

    // --json: `{ config, joined, hosts: [{ id, url, token }], harnesses, aio }` (`joined: false` and exit 1 with no config here).
    if (!hasConfig) {
      if (values.json) process.stdout.write(JSON.stringify({ config: effectiveConfigPath, joined: false, hosts: [], harnesses: [], aio, skill }) + '\n');
      else process.stdout.write(`no executor config at ${effectiveConfigPath}\n`);
      return 1;
    }
    if (values.json) {
      process.stdout.write(JSON.stringify({ config: effectiveConfigPath, joined: true, hosts, harnesses, aio, skill, skillSets }) + '\n');
      return 0;
    }
    for (const h of hosts) process.stdout.write(`${h.id}  ${h.url}  token: ${h.token ? 'yes' : 'missing (join again)'}\n`);
    process.stdout.write(`harnesses: ${harnesses.join(', ') || 'none'}\n${skillLine}${skillSetLines}`);
    return 0;
  }
  process.stderr.write(USAGE + '\n');
  return 2;
}

/**
 * `panes clean [--dry-run]` (docs/design/session-placement §5.7): with no executor running here (its
 * state lock), the tabs this machine's journals say agents-io opened: those whose agent ended are
 * closed, the rest listed with why they stay. Exit 0; 75 the executor runs (the host's `aio panes
 * clean` reaches it); 2 usage.
 */
async function panesCommand(prog: string, stateDir: string, configPath: string, rest: string[], dryRun: boolean, json = false): Promise<number> {
  if (rest[0] !== 'clean' || rest.length !== 1) return (process.stderr.write(`usage: ${prog} panes clean [--dry-run] [--json]\n`), 2);
  if (!existsSync(configPath)) return (process.stderr.write(`${prog}: no executor config at ${configPath}\n`), 1);
  const { acquireLock } = await import('./lock.js');
  let release: () => void;
  try {
    release = acquireLock(stateDir);
  } catch (e) {
    if (!(e instanceof LockError)) throw e;
    process.stderr.write(`${prog} panes clean: the executor runs here${e.pid ? ` (pid ${e.pid})` : ''}: on the host, aio panes clean reaches it (or stop it first)\n`);
    return 75;
  }
  try {
    const { loadConfig } = await import('./config.js');
    const { cleanPanes } = await import('./pane/clean.js');
    const { paneDriverFor } = await import('./pane/drivers.js');
    const { PaneHerdr } = await import('./pane/herdr.js');
    const { defaultClaudeConfigDirs } = await import('./observe/discover.js');
    const cfg = await loadConfig(configPath);
    if (!cfg.pane || cfg.pane.herdr === 'off') return (process.stdout.write(json ? JSON.stringify({ dryRun, herdr: false, tabs: [] }) + '\n' : 'herdr is off here: no tabs to clean\n'), 0);
    const dirs = [...new Set([...(cfg.pane.claudeConfigDirs ?? defaultClaudeConfigDirs()), ...[...cfg.instances.values()].flatMap((i) => ((i.launch as { configDir?: string } | undefined)?.configDir ? [(i.launch as { configDir: string }).configDir] : []))])];
    const executables = [...new Set([...cfg.instances.values()].map((i) => paneDriverFor(i.kind)?.executablePath(i)).filter((x): x is string => Boolean(x)))];
    const lines = await cleanPanes({ stateDir, hosts: Object.keys(cfg.hosts), herdr: new PaneHerdr({ ...(cfg.pane.herdrPath ? { path: cfg.pane.herdrPath } : {}) }), claudeConfigDirs: dirs, executables, dryRun });
    // --json: one object, each tab as cleanPanes said it (`where`, `label`, `state`, `why`).
    if (json) return (process.stdout.write(JSON.stringify({ dryRun, herdr: true, tabs: lines }) + '\n'), 0);
    if (!lines.length) process.stdout.write('no tabs agents-io opened are left here\n');
    for (const l of lines) process.stdout.write(`${l.where}  ${l.label ? JSON.stringify(l.label) : '-'}  ${l.state}${l.why ? `: ${l.why}` : ''}\n`);
    return 0;
  } finally {
    release();
  }
}

/**
 * `pane default [pane|headless]` (docs/design/session-placement §5.3, step 1b) and
 * `pane startup-policy [set ... | clear]`: machine-level pane configuration in this machine's
 * executor config (0600). `pane.default` is sent to hosts at the next connection; `pane.startupPolicy`
 * is loaded when the executor starts (`restart` to apply it).
 */
async function paneCommand(
  prog: string,
  configPath: string,
  rest: string[],
  v: {
    json?: boolean;
    trust?: string;
    cosmetic?: string;
    'bypass-warning'?: string;
    'api-key'?: string;
    hooks?: string;
    'trust-root'?: string[];
    'clear-trust-roots'?: boolean;
  },
): Promise<number> {
  const { readConfigFile, writePaneDefault, writePaneStartupPolicy } = await import('./config.js');
  const { applyStartupPolicyUpdate, formatStartupPolicy, StartupPolicyCliError } = await import('@agents-io/protocol');
  const [sub, second, ...more] = rest;
  const json = v.json === true;
  // Reached through the daemon's `aio exec`: the daemon is installed here, and if `aio serve` runs here, its own
  // executor (`executors.local`) is configured from aio's config, which this file is not.
  const viaDaemon = prog.startsWith('aio exec');
  const serveNoteDefault = `${prog}: for the machine aio serve runs on (local), set executors.local.pane.default in aio's config instead; aio serve writes its own executor's config at every start\n`;
  const serveNotePolicy = `${prog}: for the machine aio serve runs on (local), run \`aio pane startup-policy --local\` (or set executors.local.pane.startupPolicy in aio's config); aio serve writes its own executor's config at every start\n`;
  const hasPolicyFlags =
    v.trust !== undefined ||
    v.cosmetic !== undefined ||
    v['bypass-warning'] !== undefined ||
    v['api-key'] !== undefined ||
    v.hooks !== undefined ||
    v['trust-root'] !== undefined ||
    v['clear-trust-roots'] === true;

  const emitError = (message: string, code: number, note?: string): number => {
    if (json) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    } else {
      process.stderr.write(`${message}\n`);
      if (viaDaemon && note) process.stderr.write(note);
    }
    return code;
  };

  if (sub === 'default') {
    if (hasPolicyFlags || more.length || (second !== undefined && second !== 'pane' && second !== 'headless')) {
      return emitError(`usage: ${prog} pane default [pane|headless] [--json]`, 2);
    }
    try {
      if (second === undefined) {
        const file = readConfigFile(configPath);
        const configured = file.pane?.default;
        if (json) {
          process.stdout.write(`${JSON.stringify({ default: configured ?? 'headless', configured: configured !== undefined, configPath })}\n`);
        } else {
          process.stdout.write(`${configured ?? 'headless'}${configured === undefined ? ' (not set)' : ''}\n`);
          if (viaDaemon) process.stderr.write(serveNoteDefault);
        }
        return 0;
      }
      writePaneDefault(configPath, second);
    } catch (e) {
      return emitError(json ? (e instanceof Error ? e.message : String(e)) : `${prog}: ${e instanceof Error ? e.message : String(e)}`, 1, serveNoteDefault);
    }
    if (json) {
      process.stdout.write(`${JSON.stringify({ default: second, configured: true, configPath })}\n`);
    } else {
      if (viaDaemon) process.stderr.write(serveNoteDefault);
      process.stdout.write(
        second === 'pane'
          ? `a create that names this machine and says neither --pane nor --headless now runs in a new herdr tab here when herdr runs (read only from clients until pane input lands); the hosts hear it at the next connection (restart ${prog} run to say it now)\n`
          : `a create that names this machine runs headless unless it says --pane; the hosts hear it at the next connection (restart ${prog} run to say it now)\n`,
      );
    }
    return 0;
  }

  if (sub === 'startup-policy') {
    const policyUsage = `usage: ${prog} pane startup-policy [set [--trust ask|auto|clear] [--cosmetic ask|auto|clear] [--bypass-warning ask|auto|clear] [--api-key ask|auto|clear] [--hooks ask|auto|clear] [--trust-root <path> ...] [--clear-trust-roots] | clear] [--json]`;
    if (more.length || (second !== undefined && second !== 'set' && second !== 'clear')) {
      return emitError(policyUsage, 2);
    }
    if (second !== 'set' && hasPolicyFlags) {
      return emitError(policyUsage, 2);
    }
    try {
      if (second === undefined) {
        const policy = readConfigFile(configPath).pane?.startupPolicy;
        if (json) {
          process.stdout.write(`${JSON.stringify({ startupPolicy: policy ?? {}, configured: policy !== undefined, configPath })}\n`);
        } else {
          process.stdout.write(`${formatStartupPolicy(policy)}\n`);
          if (viaDaemon) process.stderr.write(serveNotePolicy);
        }
        return 0;
      }
      if (second === 'clear') {
        writePaneStartupPolicy(configPath, undefined);
        if (json) {
          process.stdout.write(`${JSON.stringify({ startupPolicy: {}, configured: false, cleared: true, configPath })}\n`);
        } else {
          process.stdout.write(`startupPolicy cleared; restart ${prog} run to apply it\n`);
          if (viaDaemon) process.stderr.write(serveNotePolicy);
        }
        return 0;
      }
      const current = readConfigFile(configPath).pane?.startupPolicy;
      const nextPolicy = applyStartupPolicyUpdate(current, {
        ...(v.trust !== undefined ? { trust: v.trust } : {}),
        ...(v.cosmetic !== undefined ? { cosmetic: v.cosmetic } : {}),
        ...(v['bypass-warning'] !== undefined ? { bypassWarning: v['bypass-warning'] } : {}),
        ...(v['api-key'] !== undefined ? { apiKey: v['api-key'] } : {}),
        ...(v.hooks !== undefined ? { hooks: v.hooks } : {}),
        ...(v['trust-root'] !== undefined ? { trustRoots: v['trust-root'] } : {}),
        ...(v['clear-trust-roots'] ? { clearTrustRoots: true } : {}),
      });
      writePaneStartupPolicy(configPath, nextPolicy);
      if (json) {
        process.stdout.write(`${JSON.stringify({ startupPolicy: nextPolicy ?? {}, configured: nextPolicy !== undefined, configPath })}\n`);
      } else {
        process.stdout.write(`${formatStartupPolicy(nextPolicy)}\nrestart ${prog} run to apply it\n`);
        if (viaDaemon) process.stderr.write(serveNotePolicy);
      }
      return 0;
    } catch (e) {
      if (e instanceof StartupPolicyCliError) {
        return emitError(json ? e.message : `${prog}: ${e.message}`, e.exitCode);
      }
      return emitError(json ? (e instanceof Error ? e.message : String(e)) : `${prog}: ${e instanceof Error ? e.message : String(e)}`, 1, serveNotePolicy);
    }
  }

  return emitError(`usage: ${prog} pane (default [pane|headless] | startup-policy [set ... | clear]) [--json]`, 2);
}

/**
 * `models [set --list "<cmd>" --resolve "<cmd>" [--timeout <ms>] | clear]` (docs/design/session-placement
 * §2.3): this machine's model resolver, a command the owner configures that lists model names and
 * turns one into the harness settings here (`{name}` in `--resolve` is the name, one argument; no
 * shell runs either). Without a subcommand it shows the commands. Written into this machine's
 * executor config (0600); a running executor takes it within a second (it reads the section again when the file
 * changes), with no restart.
 */
async function modelsCommand(prog: string, configPath: string, rest: string[], v: { list?: string; resolve?: string; timeout?: string; json?: boolean }): Promise<number> {
  const { configExists, readConfigFile, splitCommand, writeModelsSource } = await import('./config.js');
  const [sub, ...more] = rest;
  const json = v.json === true;
  const use = `usage: ${prog} models [set --list "<cmd>" --resolve "<cmd> {name}" [--timeout <ms>] | clear] [--json]`;
  const emitError = (message: string, code: number): number => {
    if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    else process.stderr.write(`${message}\n`);
    return code;
  };
  if (more.length || (sub !== undefined && sub !== 'set' && sub !== 'clear')) return emitError(use, 2);
  if (sub !== 'set' && (v.list !== undefined || v.resolve !== undefined || v.timeout !== undefined)) return emitError(use, 2);
  try {
    if (sub === undefined) {
      // No config here yet: no resolver either (`set` writes one).
      const m = configExists(configPath) ? readConfigFile(configPath).models : undefined;
      if (json) {
        process.stdout.write(
          `${JSON.stringify(
            m
              ? { configured: true, list: m.list, resolve: m.resolve, timeoutMs: m.timeoutMs ?? 5000, configPath }
              : { configured: false, configPath },
          )}\n`,
        );
      } else if (!m) {
        process.stdout.write(`no model resolver here (${prog} models set --list "<cmd>" --resolve "<cmd> {name}")\n`);
      } else {
        process.stdout.write(`list:    ${m.list.map(shellWord).join(' ')}\nresolve: ${m.resolve.map(shellWord).join(' ')}\ntimeout: ${m.timeoutMs ?? 5000} ms\n`);
      }
      return 0;
    }
    if (sub === 'clear') {
      writeModelsSource(configPath, undefined);
      if (json) process.stdout.write(`${JSON.stringify({ configured: false, cleared: true, configPath })}\n`);
      else process.stdout.write(`the model resolver is removed; a running ${prog} stops using it within a second\n`);
      return 0;
    }
    if (v.list === undefined || v.resolve === undefined) return emitError(use, 2);
    const timeout = v.timeout !== undefined ? Number(v.timeout) : undefined;
    if (timeout !== undefined && !Number.isInteger(timeout)) return emitError(json ? '--timeout is a number of milliseconds' : `${prog}: --timeout is a number of milliseconds`, 2);
    const list = splitCommand(v.list);
    const resolve = splitCommand(v.resolve);
    if (!list.length || !resolve.length) return emitError(use, 2);
    writeModelsSource(configPath, { list, resolve, ...(timeout !== undefined ? { timeoutMs: timeout } : {}) });
    if (json) {
      process.stdout.write(`${JSON.stringify({ configured: true, list, resolve, timeoutMs: timeout ?? 5000, configPath })}\n`);
    } else {
      process.stdout.write(`the model resolver is set; a running ${prog} uses it within a second (its names then show in aio models --on <this machine>)\n`);
    }
    return 0;
  } catch (e) {
    return emitError(json ? (e instanceof Error ? e.message : String(e)) : `${prog}: ${e instanceof Error ? e.message : String(e)}`, 1);
  }
}

/** An argv element as a shell would need it written (for showing a command). */
const shellWord = (w: string) => (/^[A-Za-z0-9_./:={}@%+-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`);

/**
 * Test-only (the observe e2e, docs/design/observe-only §12): `AIO_EXEC_OBSERVE_PS` names a file of
 * `ps` output read instead of running `ps`; `AIO_EXEC_OBSERVE_SCAN_MS` shortens the 4 s scan.
 */
function observeTestHooks(env: NodeJS.ProcessEnv) {
  const ps = env.AIO_EXEC_OBSERVE_PS;
  const scan = Number(env.AIO_EXEC_OBSERVE_SCAN_MS);
  if (!ps && !(scan > 0)) return undefined;
  return { ...(ps ? { ps: () => readFileSync(ps, 'utf8') } : {}), ...(scan > 0 ? { scanMs: scan, pace: { scanMs: scan, runningMs: 100, idleMs: 200 } } : {}) };
}

/**
 * Test-only: `AIO_EXEC_BACKOFF_MAX_MS` caps the dialer's reconnect backoff (default 60 s) so
 * multi-restart e2e tests don't accumulate exponential backoff across back-to-back host SIGKILLs.
 */
function dialerTestTimers(env: NodeJS.ProcessEnv) {
  const max = Number(env.AIO_EXEC_BACKOFF_MAX_MS);
  if (!Number.isFinite(max) || max <= 0) return undefined;
  return { backoffMaxMs: max };
}

/**
 * Set by `aio serve` for the executor it starts on its own machine (`executors.local`): `stdin` (a
 * pipe from the daemon) — `run` stops when it closes, so a daemon that died (SIGKILL) leaves no
 * executor behind holding the state directory. Removed before anything is started, so no harness
 * inherits it.
 */
export const EXEC_PARENT_ENV = 'AIO_EXEC_WITH_PARENT';

/** Run until SIGINT or SIGTERM (or, under `aio serve`, until its pipe on stdin closes). */
async function serve(stateDir: string, configPath: string, log: ExecLog, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const withParent = env[EXEC_PARENT_ENV] === 'stdin';
  delete env[EXEC_PARENT_ENV];
  delete process.env[EXEC_PARENT_ENV];
  const hooks = observeTestHooks(env);
  const timers = dialerTestTimers(env);
  const startupAbort = new AbortController();
  let exec: RunningExecutor | undefined;
  let stopping = false;
  let resolveStop: (() => void) | undefined;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (!exec) {
      startupAbort.abort();
      return;
    }
    void exec.stop().then(() => resolveStop?.());
  };
  const onStdinEnd = () => {
    log('info', 'the daemon that started this executor is gone: stopping');
    stop();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (withParent) {
    process.stdin.on('end', onStdinEnd);
    process.stdin.on('error', stop);
    process.stdin.resume();
  }
  try {
    const { runExecutor } = await import('./executor.js');
    exec = await runExecutor({
      stateDir,
      configPath,
      log,
      env,
      signal: startupAbort.signal,
      ...(hooks ? { observe: hooks } : {}),
      ...(timers ? { timers } : {}),
    });
  } catch (err) {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    if (withParent) {
      process.stdin.removeListener('end', onStdinEnd);
      process.stdin.removeListener('error', stop);
    }
    if (startupAbort.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
      return 0;
    }
    throw err;
  }
  if (stopping) {
    await exec.stop();
    return 0;
  }
  log('info', `serving ${[...exec.runtimes.keys()].join(', ')}`);
  await new Promise<void>((done) => {
    resolveStop = done;
    if (stopping) {
      void exec!.stop().then(done);
    }
  });
  return 0;
}

/** A program name without its directory and a Windows or script extension. */
const programName = (p: string) => basename(p).replace(/\.(exe|cmd|js|mjs)$/i, '');

/**
 * Whether this program was started as `aio` (a link named `aio` to it): the script's path under Node
 * (`process.argv[1]`), and for a compiled single-file binary, whose `argv[1]` is a path inside the
 * binary, the name it was started by (`process.argv0`) or its own path (`process.execPath`).
 */
export function invokedAsAio(p: { argv: readonly string[]; argv0: string; execPath: string } = process): boolean {
  return [p.argv[1], p.argv0, p.execPath].some((x) => typeof x === 'string' && x !== '' && programName(x) === 'aio');
}

export const AIO_LAUNCHER_HELP = `aio: this machine has only the executor, which runs harnesses here for a host elsewhere.
The host's commands (aio serve, aio attach, aio input, …) come with the daemon (@agents-io/daemon).

  aio exec join <invite link> [--no-run]       join a host (its owner approves), then serve it
  aio exec run                                 serve the hosts this machine joined
  aio exec keep [--slots-dir <dir>] [--state <dir>] [--config <file>] [--seed <dir>] [--link] [--probation <dur>]
                                               run under the two-slot keeper supervisor for zero-gap updates
  aio exec version [--json]                    print executor release version
  aio exec check [--config <file>] [--state <dir>] [--json]
                                               read-only config and harness module check
  aio exec update <source> [--sha256 <hex>] [--force] [--retry] [--wait] [--wait-probation]
                                               stage and switch the supervised executor to a new release
  aio exec reload [--wait] [--wait-probation]  apply a config change on the active version via check and handover
  aio exec rollback [--wait] [--wait-probation]
                                               roll back to the standby slot
  aio exec keeper-reload                       reload the keeper supervisor in place without cutting the executor
  aio exec status [--slots-dir <dir>] [--json] which hosts, token state, and keeper slot status
  aio exec observe [--follow <ref>] [--json]   local agents in terminals and Codex App
  aio exec codex-app (start | status) [--json]   share Codex App conversations on this Mac
  aio exec pane default [pane|headless] [--json]
                                               whether a session created here without --pane or
                                               --headless opens in a new herdr tab (default headless)
  aio exec pane startup-policy [set ... | clear] [--json]
                                               startup prompt policy for pane-hosted sessions here
  aio exec models [set --list "<cmd>" --resolve "<cmd> {name}" | clear] [--json]
                                               the model names this machine resolves (a command you configure)
  aio exec panes clean [--dry-run] [--json]    with the executor stopped: close the herdr tabs agents-io
                                               opened here whose agent ended
  aio secret (set <name> [--json] | list [--json] | rm <name> [--json]) [--dir <path>]
                                               manage this machine's named-secret store (values on stdin only)
  aio skill (install | status | remove) [--dir <path>] [--json]
                                               install, inspect, or remove the aio skill for hand-opened agents
  aio (whoami | agents | tell | ask | listen | timer | wait | schedule | answer | request | session read | items | rules) …
                                               agent reach commands (session pass or process proof over reach.sock);
                                               aio <command> --help: that command's options
  aio exec --help                              the options`;

/** This program's file: the script under Node, the binary itself when compiled (its `argv[1]` is no file). */
const selfFile = (p: { argv: readonly string[]; execPath: string } = process) => {
  const script = p.argv[1];
  try {
    if (script && statSync(script).isFile()) return script;
  } catch {
    // Not a file: a path inside a compiled binary.
  }
  return p.execPath;
};

/**
 * Another `aio` on PATH than this program (the same file through any link is this program): the
 * daemon's, which a link named `aio` to this program ahead of it on PATH hides.
 */
export function shadowedAio(path: string | undefined, self: string): string | undefined {
  let me;
  try {
    me = statSync(self);
  } catch {
    return undefined;
  }
  for (const dir of (path ?? '').split(delimiter)) {
    if (!dir) continue;
    const file = joinPath(dir, 'aio');
    try {
      const st = statSync(file);
      if (!st.isFile() || (st.dev === me.dev && st.ino === me.ino)) continue;
      accessSync(file, fsConstants.X_OK);
      return file;
    } catch {
      // None here, or not executable.
    }
  }
  return undefined;
}

const SKILL_USAGE = 'usage: aio skill (install | status | remove) [--dir <path>] [--state <dir>] [--config <file>] [--json]';

async function runExecutorSkillCommand(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  o: { out?: (s: string) => void; err?: (s: string) => void } = {},
): Promise<number> {
  const out = o.out ?? ((s: string) => void process.stdout.write(s));
  const err = o.err ?? ((s: string) => void process.stderr.write(s));
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        dir: { type: 'string' },
        json: { type: 'boolean' },
        config: { type: 'string' },
        state: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    err(`aio skill: ${e instanceof Error ? e.message : String(e)}\n${SKILL_USAGE}\n`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    out(`${SKILL_USAGE}\n`);
    return 0;
  }
  const [sub, ...extra] = positionals;
  if (extra.length > 0 || (sub !== 'install' && sub !== 'status' && sub !== 'remove')) {
    err(`${SKILL_USAGE}\n`);
    return 2;
  }
  if (values.dir !== undefined && !values.dir.trim()) {
    err(`aio skill: --dir requires a path\n${SKILL_USAGE}\n`);
    return 2;
  }
  let resolvedConfigPath = values.config?.trim() || env.AIO_EXEC_CONFIG?.trim() || undefined;
  // The executor's state directory, whose install record this shares (`skillRecordPath`): the one named, else the running executor's.
  const explicitState = values.state?.trim() || env.AIO_EXEC_STATE?.trim() || undefined;
  let stateDir = explicitState;
  if (explicitState) {
    resolvedConfigPath ??= findRunningExecutorForState(explicitState, env)?.configPath;
  } else {
    const discovered = discoverRunningExecutors(env);
    if (discovered.kind === 'ambiguous' && !resolvedConfigPath) {
      const message = formatAmbiguousExecutorsMessage(
        discovered.entries,
        'pass --state <dir> or --config <file>',
      );
      if (values.json) {
        out(JSON.stringify({ ok: false, error: { code: 'ambiguous_executor', message } }, null, 2) + '\n');
      }
      err(`aio skill: ${message}\n`);
      return 1;
    }
    if (discovered.kind === 'single' && (!resolvedConfigPath || discovered.entry.configPath === resolvedConfigPath)) {
      stateDir = discovered.entry.stateDir;
      resolvedConfigPath ??= discovered.entry.configPath;
    }
  }
  const { collectExecutorSkillOptions } = await import('./agent-tools.js');
  const { runSkillAction } = await import('@agents-io/protocol');
  const skillOpts = await collectExecutorSkillOptions({
    ...(resolvedConfigPath !== undefined ? { configPath: resolvedConfigPath } : {}),
    env,
    ...(values.dir !== undefined ? { dir: values.dir } : {}),
    ...(stateDir !== undefined ? { stateDir } : {}),
  });
  return runSkillAction(sub as SkillCliAction, { ...skillOpts, ...(values.json ? { json: true } : {}) }, { out, err });
}

/** `aio …` on a machine with only the executor: `aio exec <op> …` is this program's `<op> …`; agent reach ops run over `AIO_SOCKET`; anything else gets the help. */
export async function aioLauncher(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, o: { out?: (s: string) => void; err?: (s: string) => void; self?: string } = {}): Promise<number> {
  if (argv[0] === 'exec') return main(argv.slice(1), env, 'aio exec');
  if (argv[0] === 'secret') return main(argv, env, 'aio');
  if (argv[0] === 'hold-daemon' || argv[0] === 'codex-own-guard') return main(argv, env, 'aio');
  if (argv[0] === 'skill') return runExecutorSkillCommand(argv.slice(1), env, o);
  if (argv[0] && REACH_CLI_COMMANDS.has(argv[0])) return runReachCli(argv, env);
  const help = argv.length === 0 || ['help', '--help', '-h'].includes(argv[0]!);
  const write = help ? (o.out ?? ((s) => void process.stdout.write(s))) : (o.err ?? ((s) => void process.stderr.write(s)));
  // The daemon is here after all, behind this link on PATH: say which `aio` has the command.
  const other = help ? undefined : shadowedAio(env.PATH, o.self ?? selfFile());
  const hidden = other ? `aio: this aio is the executor's link and comes first on PATH; the daemon's aio is ${other}: remove this link, or run that one\n` : '';
  write(`${help ? '' : `aio: unknown command ${JSON.stringify(argv[0])} here\n${hidden}`}${AIO_LAUNCHER_HELP}\n`);
  return help ? 0 : 2;
}

// A compiled binary's `argv[1]` is a path inside the binary (realpath fails) and its `import.meta.url`
// may not be the entry's: `import.meta.main` first (Node 24.2+, bun), then the path compare.
const realOr = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
const invoked = process.argv[1] ? pathToFileURL(realOr(process.argv[1])).href : undefined;
if ((import.meta as { main?: boolean }).main ?? invoked === import.meta.url) {
  // What a command imports from here on is compiled once and cached on disk (os.tmpdir()/node-compile-cache; off with
  // NODE_DISABLE_COMPILE_CACHE=1). A compiled single-file binary may not have it.
  nodeModule.enableCompileCache?.();
  installStdioEpipeGuard();
  // Reached through `aio exec` of the daemon: only the usage lines use the name; harnesses never see it.
  const prog = process.env[EXEC_PROG_ENV] || 'aio-exec';
  delete process.env[EXEC_PROG_ENV];
  // Through the executor's launcher (`aioLauncherScript`): the name it was started by is the launcher's, never inherited.
  const launchedAs = process.env[AIO_LAUNCHED_AS_ENV] || undefined;
  delete process.env[AIO_LAUNCHED_AS_ENV];
  const asAio = invokedAsAio(launchedAs ? { argv: [process.argv[0] ?? '', launchedAs], argv0: process.argv0, execPath: process.execPath } : process);
  (asAio ? aioLauncher(process.argv.slice(2), process.env, launchedAs ? { self: launchedAs } : {}) : main(process.argv.slice(2), process.env, prog)).then(
    (code) => flushAndExit(code),
    (err: unknown) => {
      process.stderr.write(`${asAio ? 'aio exec' : prog}: ${err instanceof Error ? err.message : String(err)}\n`);
      flushAndExit(1);
    },
  );
}
