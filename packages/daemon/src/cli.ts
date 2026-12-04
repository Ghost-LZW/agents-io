#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { Attention, ExplainResult, InputSource, LoopGuardTrip, ModuleCliCommand, RenderedMessage, ReplyRoute, RouteExplanation, RunEnded, RunStart, SessionEvent, SessionLaunch, SessionScope, Tier, TuiAttach } from '@agents-io/protocol';
import { runAttach } from './attach.js';
import { handOver } from './exec.js';
import {
  CLI_COMMON_OPTIONS,
  CommandError,
  ConfigError,
  DaemonUnavailable,
  LocalClient,
  TokenError,
  consoleUrlPath,
  harnessModuleCommands,
  readTokenFile,
  testHooksFromEnv,
  tokenPath,
  type LoadOptions,
  type ModuleLaunch,
} from '@agents-io/kernel';
import { consoleProof } from '@agents-io/console';
import { builtinHarnesses, builtinModules } from './bundle.js';
import { Gateway, loadConfig, loadConfigModules } from './defaults.js';
import { WATCH_SPEC_HELP, formatWatch, parseDuration, parseWatchSpec } from './watch-spec.js';

const USAGE = `aio: the agents-io daemon and its CLI

daemon
  aio serve     [--harness <instance>] [--token-file <path>]   (stable host token: read, or generated 0600)

local ends (as the local principal)
  aio attach    [--session <key>] [--tier full|card|headline|final] [--from <seq>] [--verbose]
  aio tui       [--session <key>]                                   (the harness's own terminal UI on the session: Codex over unix, Claude Code)
  aio input     [--session <key>] [--mode queue|steer|interrupt] [--wait [--timeout 2m]] <text…>
                                                                      (--wait: prints the answer; exits 1 if the input is rejected, 124 on --timeout)
  aio sessions                                                        (one line each; last column: attention, what is pending now)
  aio watch     add [--session <target>] key=value… | list [--session <target>] | remove <id>

host commands (authenticate with the token file next to the socket; docs/HOSTS.md §5)
  aio run       --agent <task agent> [--run-id <id>] [--cwd <dir>] [--env K=V …] [--timeout 10m]
                [--observe <route json> …] [--preset <name>] [--model <m>] [--effort <e>] [--profile <p>]
                [--input-id <id>] [--correlation <id>] -- <instruction text>
                                                                      (blocks; exits with the run's exit code)
  aio send      --route <route json> --operation-id <id> [--file message.json|-] [--text <text>]
  aio tail      --consumer <name> [--from <cursor>] [--once]          (JSON lines, each with its cursor)
  aio ack       --consumer <name> <cursor>
  aio redispatch <cursor> [--agent <name>] [--session main|per-conversation|per-thread|topic|<key json>]
                [--cwd <dir>] [--env K=V …]                           (a queued item to a session, original sender kept)
  aio schedule  add --id <id> (--cron "<m h dom mon dow>" [--tz <zone>] | --at <time> | --every <minutes>)
                [--session <key> | --route <route json> | --to-host] --text <text>  | list [--session <key>] | remove <id>
                                                                      (docs/design/schedules)
  aio bindings  put [--file table.json|-] | get
  aio explain   <inputId | operationId> [--chain]                    (routing record; a delivery's turn and inputs;
                                                                       --chain: an agent input back to the root of its chain)
  aio verify    <channelRef>                                          (channel:<channel>/<message id>)
  aio backend   list                                                  (backends: key id, connections, backlog, send grants; never a key)
  aio backend   key <id> [--read]                                     (a first key, printed once on stdout; only its SHA-256 is kept)
  aio backend   rotate <id> [--read]                                  (a new key; the old one stops working at once)
  aio backend   revoke <id> [--read]                                  (no key: the backend cannot connect)
  aio backend   forget <id>                                           (drops its queue items, cursor and send grants; keeps its keys)
                                                                      (--read: the backend's read key instead, kept and rotated on its own.
                                                                       It only observes: the backend's queue items and their media; it acks,
                                                                       sends and uploads nothing)

test hooks (fault injection; only when \`aio serve\` runs with AIO_TEST_HOOKS=1, host token as above; docs/HOSTS.md §4.3)
  aio replay    --input <inputId> [--times N]                         (a channel message accepted earlier, to the gateway again;
                                                                       prints each copy's accepted / duplicate and its channelRef)
  aio fault     [list] | drop-response --channel <id> [--account <a>] [--conversation <c>] --next <N> | clear
                                                                      (the next N sends go out, their responses are dropped: unknown;
                                                                       --conversation: only sends to that chat, e.g. a Lark chat_id)

console (HTTP + WebSocket API for web UIs, on 127.0.0.1:7464 by default; config \`console\`)
  aio console-link                                                    (prints a one-time login URL, valid 5 min)

executor (this machine runs harnesses for a host elsewhere; docs/HOSTS.md §4.14)
  aio exec      join <invite link> [--no-run] | run | status | observe [--follow <ref>] [--json]
                                                                      (aio exec --help: all of them; hands over to the executor program)
${moduleUsage()}

watch keys: ${WATCH_SPEC_HELP}

--harness: a name from \`harnesses\` (or claude-code|codex: that kind's first instance)
run exit codes: 0 completed, 1 failed, 3 ambiguous, 124 timed out, 130 interrupted
other exit codes: 1 failed, 2 usage/config error, 69 daemon not running, 77 not authorized

common: --config <aio.config.json> (or $AIO_CONFIG)  --env-file <.env.live>
        --socket <path> (or $AIO_SOCKET; default from the config)  --name <host name> (default aio-<command>)`;

/** The commands the built-in feature modules add (`ModuleManifest.cli`), for the help. */
function moduleUsage(): string {
  const lines = builtinModules.cliCommands().map(({ name, module, command }) => `  aio ${name.padEnd(12)} ${command.usage}   [module ${module}]`);
  return lines.length ? `\nfeature modules (their section on in the daemon's config)\n${lines.join('\n')}` : '';
}

const TIERS = ['full', 'card', 'headline', 'final'];

export interface CliArgs {
  cmd: string;
  values: Record<string, string | boolean | string[] | undefined>;
  rest: string[];
}

export function parseCli(argv: string[]): CliArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        config: { type: 'string' },
        'env-file': { type: 'string' },
        socket: { type: 'string' },
        name: { type: 'string' },
        harness: { type: 'string' },
        session: { type: 'string' },
        tier: { type: 'string' },
        from: { type: 'string' },
        mode: { type: 'string' },
        // --only, --data-dir: aio-e2e (packages/daemon-e2e) parses its arguments with this parser.
        only: { type: 'string' },
        'data-dir': { type: 'string' },
        wait: { type: 'boolean' },
        id: { type: 'string' },
        cron: { type: 'string' },
        tz: { type: 'string' },
        at: { type: 'string' },
        every: { type: 'string' },
        missed: { type: 'string' },
        'to-host': { type: 'boolean' },
        verbose: { type: 'boolean', short: 'v' },
        'no-color': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        agent: { type: 'string' },
        'run-id': { type: 'string' },
        cwd: { type: 'string' },
        env: { type: 'string', multiple: true },
        timeout: { type: 'string' },
        observe: { type: 'string', multiple: true },
        quiet: { type: 'boolean', short: 'q' },
        route: { type: 'string' },
        'operation-id': { type: 'string' },
        file: { type: 'string' },
        text: { type: 'string' },
        consumer: { type: 'string' },
        once: { type: 'boolean' },
        limit: { type: 'string' },
        'token-file': { type: 'string' },
        chain: { type: 'boolean' },
        read: { type: 'boolean' },
        preset: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        profile: { type: 'string' },
        'input-id': { type: 'string' },
        correlation: { type: 'string' },
        input: { type: 'string' },
        times: { type: 'string' },
        channel: { type: 'string' },
        account: { type: 'string' },
        conversation: { type: 'string' },
        next: { type: 'string' },
      },
    });
  } catch (e) {
    throw new ConfigError((e as Error).message);
  }
  const { values, positionals } = parsed;
  const [cmd = 'help', ...rest] = positionals;
  if (values.tier !== undefined && !TIERS.includes(values.tier)) throw new ConfigError(`--tier must be one of ${TIERS.join(', ')}`);
  if (values.from !== undefined && !/^\d+$/.test(values.from)) throw new ConfigError(cmd === 'tail' ? '--from must be a cursor number' : '--from must be a seq number');
  if (values.mode !== undefined && !['queue', 'steer', 'interrupt'].includes(values.mode)) throw new ConfigError('--mode must be queue, steer or interrupt');
  if (values.limit !== undefined && !/^[1-9]\d*$/.test(values.limit)) throw new ConfigError('--limit must be a positive number');
  if (values.times !== undefined && !/^[1-9]\d*$/.test(values.times)) throw new ConfigError('--times must be a positive number');
  if (values.next !== undefined && !/^[1-9]\d*$/.test(values.next)) throw new ConfigError('--next must be a positive number');
  return { cmd: values.help ? 'help' : cmd, values, rest };
}

const str = (a: CliArgs, k: string) => (typeof a.values[k] === 'string' ? (a.values[k] as string) : undefined);
const list = (a: CliArgs, k: string) => (Array.isArray(a.values[k]) ? (a.values[k] as string[]) : []);

function need(a: CliArgs, k: string): string {
  const v = str(a, k);
  if (!v) throw new ConfigError(`${a.cmd}: --${k} is required`);
  return v;
}

/** Where the config is and how to read it, from the common options. */
function loadOptions(a: CliArgs): LoadOptions {
  return {
    ...(str(a, 'config') ? { path: str(a, 'config') } : {}),
    ...(str(a, 'env-file') ? { envFile: str(a, 'env-file') } : {}),
    ...(str(a, 'harness') ? { harness: str(a, 'harness') } : {}),
  };
}

function config(a: CliArgs, extra: Partial<LoadOptions> = {}) {
  return loadConfig({ ...loadOptions(a), ...extra });
}

/** The daemon's socket: --socket, $AIO_SOCKET, else the config's `socketPath`. */
export function socketOf(a: CliArgs, env: NodeJS.ProcessEnv = process.env): string {
  const s = str(a, 'socket') ?? env.AIO_SOCKET;
  return s ? resolve(s) : config(a, { channels: false }).socketPath;
}

/** Connect and authenticate as a host (not THE host: no consumer, no callouts). */
async function hostClient(a: CliArgs): Promise<LocalClient> {
  return (await hostClientHello(a)).client;
}

/** `hostClient`, with what the daemon answered to the hello (its features). */
async function hostClientHello(a: CliArgs): Promise<{ client: LocalClient; hello: Awaited<ReturnType<LocalClient['hello']>> }> {
  const socket = socketOf(a);
  const token = readTokenFile(tokenPath(socket));
  const client = await LocalClient.connect(socket);
  try {
    const hello = await client.hello({ token, name: str(a, 'name') ?? `aio-${a.cmd}` });
    return { client, hello };
  } catch (e) {
    client.close();
    throw e;
  }
}

async function readInput(file: string | undefined): Promise<string> {
  if (file !== undefined && file !== '-') {
    try {
      return readFileSync(file, 'utf8');
    } catch (e) {
      throw new ConfigError(`cannot read ${file}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
    }
  }
  if (process.stdin.isTTY) throw new ConfigError('reading JSON from stdin, but stdin is a terminal (pipe it, or use --file)');
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function json<T>(text: string, what: string): T {
  try {
    return JSON.parse(text) as T;
  } catch (e) {
    throw new ConfigError(`${what} is not JSON: ${(e as Error).message}`);
  }
}

const print = (v: unknown) => console.log(JSON.stringify(v, null, 2));

async function serve(a: CliArgs): Promise<number> {
  // The modules the config names (`modules`, module channel files) first: what they say about the config is read as it resolves.
  const registries = await loadConfigModules(loadOptions(a));
  const c = config(a, registries);
  const tokenFile = str(a, 'token-file');
  let gw: Gateway;
  try {
    // Test hooks only from the daemon's own environment, never from the config file (SE-6).
    gw = await Gateway.start({
      config: c,
      ...registries,
      console: c.console.enabled,
      ...(tokenFile ? { tokenFile: resolve(tokenFile) } : {}),
      ...(testHooksFromEnv(process.env) ? { testHooks: true } : {}),
      logger: (level, msg) => console.error(`[aio] ${level}: ${msg}`),
    });
  } catch (e) {
    // A bad operator token file is a configuration error, not "daemon not running".
    if (e instanceof TokenError) throw new ConfigError(e.message);
    throw e;
  }
  let version = 'not probed';
  try {
    version = (await gw.harness().probe()).version;
  } catch (e) {
    console.error(`[aio] warn: harness probe failed: ${(e as Error).message}`);
  }
  console.error(`[aio] serving on ${c.socketPath} (host token in ${tokenPath(c.socketPath)})`);
  // Names and kinds only: instance env values are secrets.
  const instances = Object.values(c.harnesses).map((i) => `${i.name} (${i.kind}${i.name === c.defaultHarness ? `, default, ${version}` : ''})`);
  console.error(`[aio] harnesses: ${instances.join(', ')}; log ${c.logPath}; local principal ${c.local.principal.id}; default session ${c.local.session}`);
  const agents = Object.values(c.agents).map((x) => `${x.name} (${x.mode}, ${x.preset ? `preset ${x.preset} on ` : ''}${x.harness}${x.name === c.defaultAgent ? ', default' : ''})`);
  console.error(`[aio] agents: ${agents.join(', ') || 'none'}; bindings: ${c.table ? `${c.table.bindings.length} from config` : 'owners default table'}`);
  // The presets the module providing them gives (named run defaults; none in a build without it).
  const presets = gw.namedRuns.names().flatMap((name) => gw.namedRuns.get(name) ?? []).map((p) => `${p.name} (${p.harness}${p.model ? ` ${p.model}` : ''}${p.effort ? ` ${p.effort}` : ''})`);
  if (presets.length) console.error(`[aio] presets: ${presets.join(', ')} (/preset <name> in a chat switches its session)`);
  console.error(`[aio] channels: ${c.channels.map((ch) => ch.type).join(', ') || 'none'}; owners: ${c.policy.owners.length}`);
  if (gw.console) console.error(`[aio] console API on ${gw.console.url} (login link: aio console-link)`);
  await new Promise<void>((done) => {
    let stopping = false;
    const stop = (sig: string) => {
      if (stopping) process.exit(130);
      stopping = true;
      console.error(`[aio] ${sig}: stopping (again to force)`);
      void gw.stop().finally(done);
    };
    process.on('SIGINT', () => stop('SIGINT'));
    process.on('SIGTERM', () => stop('SIGTERM'));
  });
  return 0;
}

async function attach(a: CliArgs): Promise<number> {
  const c = config(a, { channels: false });
  const client = await LocalClient.connect(str(a, 'socket') ?? process.env.AIO_SOCKET ?? c.socketPath);
  await runAttach({
    client,
    sessionKey: str(a, 'session') ?? c.local.session,
    tier: (str(a, 'tier') ?? 'full') as Tier,
    ...(str(a, 'from') !== undefined ? { fromSeq: Number(str(a, 'from')) } : {}),
    input: process.stdin,
    output: process.stdout,
    color: !a.values['no-color'] && process.stdout.isTTY === true,
    verbose: a.values.verbose === true,
  });
  return 0;
}

/** `aio input`: a local input into a session (what `aio-dev send` was). */
async function input(a: CliArgs): Promise<number> {
  const c = config(a, { channels: false });
  const text = a.rest.join(' ').trim();
  if (!text) throw new ConfigError('input: nothing to send');
  const sessionKey = str(a, 'session') ?? c.local.session;
  const limit = str(a, 'timeout');
  const timeoutMs = a.values.wait && limit !== undefined ? parseDuration(limit) : undefined;
  const client = await LocalClient.connect(str(a, 'socket') ?? process.env.AIO_SOCKET ?? c.socketPath);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // `card`, not `final`: it also carries `input.rejected` / `input.cancelled`, so a wait for an input
    // that never starts a turn (e.g. the harness failed to start) ends instead of blocking forever.
    const sub = a.values.wait ? await client.subscribe({ sessionKey, tier: 'card', fromSeq: (await client.sessions()).find((s) => s.sessionKey === sessionKey)?.head ?? 0 }) : undefined;
    const r = await client.input(sessionKey, text, (str(a, 'mode') ?? 'queue') as 'queue');
    console.log(`${r.inputId} ${r.disposition}`);
    if (!sub) return 0;
    let timedOut = false;
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        void sub.close();
      }, timeoutMs);
    }
    let turnId: string | undefined;
    for await (const e of sub) {
      const b = e.body;
      if (b.t === 'turn.started' && b.inputIds.includes(r.inputId)) turnId = b.turnId;
      if (b.t === 'text.snapshot' && b.final && e.audience === 'answer' && turnId !== undefined && e.turnId === turnId) console.log(b.text);
      if ((b.t === 'input.rejected' || b.t === 'input.cancelled') && b.inputIds.includes(r.inputId) && turnId === undefined) {
        console.error(`${b.t === 'input.rejected' ? 'rejected' : 'cancelled'}: ${b.reason}`);
        return 1;
      }
      if (b.t === 'turn.completed' && b.turnId === turnId) {
        if (b.status !== 'completed') console.error(`turn ${b.status}`);
        return b.status === 'completed' ? 0 : 1;
      }
    }
    if (timedOut) {
      console.error(`input: no answer within ${limit}`);
      return 124;
    }
    return 1;
  } finally {
    if (timer) clearTimeout(timer);
    client.close();
  }
}

/**
 * `aio tui`: the harness's own terminal UI on a session (decision 15). The daemon keeps the
 * session and its channels; the TUI is one more client of the same thread, so channel messages
 * show up in it and what is typed there is in the session's log.
 */
async function tui(a: CliArgs): Promise<number> {
  const client = await LocalClient.connect(socketOf(a));
  let t: TuiAttach;
  try {
    t = await client.tuiAttach(str(a, 'session'));
  } finally {
    client.close();
  }
  if (process.stderr.isTTY) console.error(`aio: ${t.sessionKey} → ${t.harness} ${t.nativeId}`);
  const env = { ...process.env };
  for (const k of t.unsetEnv ?? []) delete env[k];
  const child = spawn(t.command, t.args, { cwd: t.cwd, stdio: 'inherit', env: { ...env, ...t.env } });
  return new Promise((done, fail) => {
    child.on('error', (e) => fail(new CommandError('spawn_failed', `${t.command}: ${e.message}`)));
    child.on('exit', (code, signal) => done(code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1)));
  });
}

async function sessions(a: CliArgs): Promise<number> {
  const client = await LocalClient.connect(socketOf(a));
  for (const s of await client.sessions()) console.log(`${s.sessionKey}\t${s.state}\tseq ${s.head}${s.turnId ? `\tturn ${s.turnId}` : ''}${s.pendingRequests.length ? `\trequests ${s.pendingRequests.join(',')}` : ''}${s.launch?.cwd ? `\tcwd ${s.launch.cwd}` : ''}${s.launch?.envKeys.length ? `\tenv ${s.launch.envKeys.join(',')}` : ''}${s.attention ? `\t${attentionColumn(s.attention)}` : ''}`);
  client.close();
  return 0;
}

/**
 * The last column of `aio sessions` (feature `attention`, LN-11): `attention <state>`, then what is
 * pending, e.g. `attention needs_you (request r1, 2 queued)`; a daemon without the feature: no column.
 */
export function attentionColumn(a: Attention): string {
  const what = a.reasons.map((r) => (r.kind === 'request' ? `request ${r.requestId}` : r.kind === 'failed' ? `failed${r.code !== undefined ? ` ${r.code}` : ''}` : r.kind === 'stalled' ? 'stalled' : `${r.inputIds.length} queued`));
  return `attention ${a.state}${what.length ? ` (${what.join(', ')})` : ''}`;
}

async function watch(a: CliArgs): Promise<number> {
  const c = config(a, { channels: false });
  const [sub = 'list', ...tokens] = a.rest;
  const session = str(a, 'session');
  const client = await LocalClient.connect(str(a, 'socket') ?? process.env.AIO_SOCKET ?? c.socketPath);
  try {
    switch (sub) {
      case 'add': {
        const w = await client.watchAdd(parseWatchSpec(tokens, session ?? c.local.session));
        console.log(formatWatch(w));
        return 0;
      }
      case 'list':
      case 'ls': {
        const ws = await client.watchList(session);
        for (const w of ws) console.log(formatWatch(w));
        if (!ws.length) console.error('no watches');
        return 0;
      }
      case 'remove':
      case 'rm': {
        if (!tokens[0]) throw new ConfigError('usage: aio watch remove <id>');
        const r = await client.watchRemove(tokens[0]);
        console.log(r.removed ? `removed ${tokens[0]}` : `no watch ${tokens[0]}`);
        return r.removed ? 0 : 1;
      }
      default:
        throw new ConfigError(`unknown watch command ${sub} (add, list, remove)`);
    }
  } finally {
    client.close();
  }
}

/** `--env K=V` pairs (values may contain `=`). */
export function parseEnvPairs(pairs: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of pairs) {
    const eq = p.indexOf('=');
    const k = eq > 0 ? p.slice(0, eq) : '';
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new ConfigError(`--env ${JSON.stringify(eq > 0 ? k : p)}: expected NAME=value`);
    out[k] = p.slice(eq + 1);
  }
  return out;
}

/** The run request `aio run` sends, from its arguments. */
export function runRequest(a: CliArgs, cwd = process.cwd()): Omit<RunStart, 'v' | 'type' | 'id'> {
  const agent = need(a, 'agent');
  const text = a.rest.join(' ').trim();
  if (!text) throw new ConfigError('run: no instruction (put it after --: aio run --agent <name> -- <instruction>)');
  const env = parseEnvPairs(list(a, 'env'));
  const routes = list(a, 'observe').map((r) => json<ReplyRoute>(r, '--observe'));
  const timeout = str(a, 'timeout');
  // The daemon checks them (`bad_override`); an older one ignores them (feature `run.overrides`).
  const overrides = Object.fromEntries((['preset', 'model', 'effort', 'profile'] as const).flatMap((k) => (str(a, k) !== undefined ? [[k, str(a, k)!]] : [])));
  return {
    runId: str(a, 'run-id') ?? `run_${randomUUID()}`,
    agent,
    input: [{ type: 'text', text }],
    ...(str(a, 'cwd') !== undefined ? { cwd: resolve(cwd, str(a, 'cwd')!) } : {}),
    ...(Object.keys(env).length ? { env } : {}),
    ...(routes.length ? { observe: { routes } } : {}),
    ...(timeout !== undefined ? { timeoutMs: parseDuration(timeout) } : {}),
    ...(Object.keys(overrides).length ? { overrides } : {}),
    ...(str(a, 'input-id') !== undefined ? { inputId: str(a, 'input-id')! } : {}),
    ...(str(a, 'correlation') !== undefined ? { correlation: str(a, 'correlation')! } : {}),
  };
}

/** One short stderr line per notable run event (undefined: nothing to say). */
export function progressLine(e: SessionEvent): string | undefined {
  const b = e.body;
  const cut = (s: string, n = 120) => (s.length > n ? `${s.slice(0, n - 1)}…` : s).replace(/\s+/g, ' ');
  switch (b.t) {
    case 'turn.started':
      return `▸ started${b.run ? ` (${b.run.harness}, ${b.run.model || 'default model'}${b.run.effort ? `, effort ${b.run.effort}` : ''}, ${b.run.profile})` : ''}`;
    case 'item.started':
      return b.item.type === 'reasoning' || b.item.type === 'agent_message' ? undefined : `  · ${b.item.type}: ${cut(b.item.title)}`;
    case 'item.completed':
      return b.item.status === 'failed' || b.item.status === 'declined' ? `  ✗ ${b.item.type} ${b.item.status}: ${cut(b.item.title)}` : undefined;
    case 'request.opened':
      return `  ? ${b.kind} ${b.requestId}: ${cut(b.title ?? '')} (${b.resolver?.kind ?? 'pending'})`;
    case 'notice':
      return `  ! ${cut(b.message)}`;
    case 'turn.completed':
      return `▪ ${b.status}${b.error ? ` (${b.error.code}${b.error.message ? `: ${cut(b.error.message, 200)}` : ''})` : ''}`;
    default:
      return undefined;
  }
}

async function runCmd(a: CliArgs): Promise<number> {
  const req = runRequest(a);
  const quiet = a.values.quiet === true;
  const client = await hostClient(a);
  const sessionKey = `run:${req.runId}`;
  if (!str(a, 'run-id') && !quiet) console.error(`run id ${req.runId}`);
  let answer = '';
  let completedSeen = false;
  let onSig: (() => void) | undefined;
  try {
    // Subscribe first (the session is empty until the run starts), so no event is missed.
    const sub = await client.subscribe({ sessionKey, tier: 'full', fromSeq: 0 });
    const pump = (async () => {
      for await (const e of sub) {
        if (e.body.t === 'text.snapshot' && e.body.final && e.audience === 'answer') answer = e.body.text;
        if (e.body.t === 'turn.completed') completedSeen = true;
        const line = quiet ? undefined : progressLine(e);
        if (line) process.stderr.write(line + '\n');
      }
    })();
    let cancelled = false;
    onSig = () => {
      if (cancelled) process.exit(130);
      cancelled = true;
      console.error('cancelling the run (again to stop waiting)');
      void client.runCancel(req.runId, 'aio run interrupted').catch(() => undefined);
    };
    process.on('SIGINT', onSig);
    process.on('SIGTERM', onSig);
    const started = await client.runStart(req);
    const ended: RunEnded = started.ended ?? (await client.runEndedOf(req.runId));
    // The turn's events precede run.ended on this connection; let the pump catch up.
    for (let i = 0; i < 50 && !completedSeen; i++) await new Promise((r) => setTimeout(r, 10));
    await sub.close();
    void pump;
    if (answer) process.stdout.write(answer.endsWith('\n') ? answer : answer + '\n');
    if (!quiet) console.error(`run ${req.runId} ${ended.status} (exit ${ended.exitCode})${ended.error ? `: ${ended.error.code}${ended.error.message ? ` ${ended.error.message}` : ''}` : ''}`);
    return ended.exitCode;
  } finally {
    if (onSig) {
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
    }
    client.close();
  }
}

async function send(a: CliArgs): Promise<number> {
  const route = json<ReplyRoute>(need(a, 'route'), '--route');
  const operationId = need(a, 'operation-id');
  const text = str(a, 'text');
  const message: RenderedMessage = text !== undefined ? { text } : json<RenderedMessage>(await readInput(str(a, 'file')), 'the message');
  const client = await hostClient(a);
  try {
    const r = await client.deliver({ operationId, route, message });
    print(r);
    return r.status === 'delivered' ? 0 : 1;
  } finally {
    client.close();
  }
}

async function schedule(a: CliArgs): Promise<number> {
  const [sub = 'list', ...tokens] = a.rest;
  const client = await hostClient(a);
  try {
    switch (sub) {
      case 'add': {
        const cron = str(a, 'cron');
        const at = str(a, 'at');
        const every = str(a, 'every');
        const when = cron !== undefined ? { cron, ...(str(a, 'tz') ? { tz: str(a, 'tz')! } : {}) } : at !== undefined ? { at } : every !== undefined ? { everyMinutes: Number(every) } : undefined;
        if (!when) throw new ConfigError('aio schedule add needs --cron, --at or --every');
        const route = str(a, 'route');
        const session = str(a, 'session');
        const action = a.values['to-host'] === true ? 'host' : route !== undefined && session === undefined ? 'message' : 'turn';
        const r = await client.schedulePut({
          id: need(a, 'id'),
          when,
          action,
          ...(action === 'turn' ? { target: { sessionKey: session ?? 'main' } } : {}),
          ...(route !== undefined ? { route: JSON.parse(route) } : {}),
          text: need(a, 'text'),
          ...(str(a, 'missed') ? { missed: str(a, 'missed') as 'once' | 'skip' } : {}),
        });
        console.log(JSON.stringify(r.schedule));
        return 0;
      }
      case 'list':
      case 'ls': {
        const r = await client.scheduleList(str(a, 'session'));
        // A schedule whose latest firing did not go out says why, after the rest of its line.
        for (const x of r.schedules) {
          const failed = x.lastFailure ? `\tlast firing (due ${new Date(x.lastFailure.scheduledAt).toISOString()}) not delivered: ${x.lastFailure.reason}` : '';
          console.log(`${x.id}\t${x.action}\t${x.nextAt === null ? 'never' : new Date(x.nextAt).toISOString()}\t${x.createdBy}\t${x.text}${failed}`);
        }
        if (!r.schedules.length) console.error('no schedules');
        return 0;
      }
      case 'remove':
      case 'rm': {
        if (!tokens[0]) throw new ConfigError('usage: aio schedule remove <id>');
        const r = await client.scheduleRemove(tokens[0]);
        console.log(r.removed ? `removed ${tokens[0]}` : `no schedule ${tokens[0]}`);
        return r.removed ? 0 : 1;
      }
      default:
        throw new ConfigError(`unknown schedule command ${sub} (add, list, remove)`);
    }
  } finally {
    client.close();
  }
}

async function tail(a: CliArgs): Promise<number> {
  const consumer = need(a, 'consumer');
  const once = a.values.once === true;
  const limit = str(a, 'limit') ? Number(str(a, 'limit')) : 100;
  const client = await hostClient(a);
  let stop = false;
  const onSig = () => {
    stop = true;
    client.close();
  };
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);
  process.stdout.on('error', onSig); // EPIPE: the reader went away
  let after = str(a, 'from') !== undefined ? Number(str(a, 'from')) : undefined;
  try {
    while (!stop) {
      const r = await client.inboundRead({ consumer, ...(after !== undefined ? { after } : {}), limit, waitMs: once ? 0 : 30_000 });
      for (const item of r.items) process.stdout.write(JSON.stringify(item) + '\n');
      // Pull never moves the cursor: continue after what was printed, whatever is acked.
      after = r.items.at(-1)?.cursor ?? after ?? r.acked;
      if (once && r.items.length < limit) break;
    }
    return 0;
  } catch (e) {
    if (stop) return 0;
    throw e;
  } finally {
    process.off('SIGINT', onSig);
    process.off('SIGTERM', onSig);
    process.stdout.off('error', onSig);
    client.close();
  }
}

async function ack(a: CliArgs): Promise<number> {
  const consumer = need(a, 'consumer');
  const cursor = a.rest[0];
  if (!cursor || !/^\d+$/.test(cursor)) throw new ConfigError('usage: aio ack --consumer <name> <cursor>');
  const client = await hostClient(a);
  try {
    const r = await client.inboundAck(consumer, Number(cursor));
    console.log(`${r.consumer} acked ${r.acked}`);
    return 0;
  } finally {
    client.close();
  }
}

/** The `inbound.redispatch` request `aio redispatch` sends, from its arguments. */
export function redispatchRequest(a: CliArgs): { cursor: number; agent?: string; session?: SessionScope; launch?: SessionLaunch } {
  const cursor = a.rest[0];
  if (!cursor || !/^\d+$/.test(cursor)) throw new ConfigError('usage: aio redispatch <cursor> [--agent <name>] [--session <scope>] [--cwd <dir>] [--env K=V …]');
  const s = str(a, 'session');
  let session: SessionScope | undefined;
  if (s !== undefined) {
    if (['main', 'per-conversation', 'per-thread', 'topic'].includes(s)) session = s as SessionScope;
    else if (s.trimStart().startsWith('{')) session = json<SessionScope>(s, '--session');
    else session = { key: s };
  }
  const env = parseEnvPairs(list(a, 'env'));
  const cwd = str(a, 'cwd');
  const launch: SessionLaunch | undefined = cwd !== undefined || Object.keys(env).length ? { ...(cwd !== undefined ? { cwd } : {}), ...(Object.keys(env).length ? { env } : {}) } : undefined;
  const agent = str(a, 'agent');
  return { cursor: Number(cursor), ...(agent !== undefined ? { agent } : {}), ...(session !== undefined ? { session } : {}), ...(launch ? { launch } : {}) };
}

async function redispatch(a: CliArgs): Promise<number> {
  const req = redispatchRequest(a);
  const client = await hostClient(a);
  try {
    print(await client.inboundRedispatch(req));
    return 0;
  } finally {
    client.close();
  }
}

async function bindings(a: CliArgs): Promise<number> {
  const [sub] = a.rest;
  if (sub !== 'put' && sub !== 'get') throw new ConfigError('usage: aio bindings put [--file table.json|-] | aio bindings get');
  const table = sub === 'put' ? json<Record<string, unknown>>(await readInput(str(a, 'file')), 'the table') : undefined;
  const client = await hostClient(a);
  try {
    if (sub === 'get') {
      print(await client.bindingsGet());
      return 0;
    }
    // `{ table: … }` (a bindings.put frame's body) or the table itself.
    const t = (table && 'table' in table ? table.table : table) as Parameters<LocalClient['bindingsPut']>[0];
    const r = await client.bindingsPut(t);
    print(r);
    if (!r.active) console.error(`note: table ${r.version} is installed but not active (${r.suspended ?? 'inactive'}): with onHostDown "suspend" (the default) it routes only while a host is connected (consumer or callouts)`);
    return 0;
  } finally {
    client.close();
  }
}

function formatInputSource(s: InputSource): string {
  const parts: string[] = [s.kind];
  if (s.channel) parts.push(`channel=${s.channel.id}/${s.channel.kind}${s.channel.name ? `(${s.channel.name})` : ''}`);
  if (s.replyTo) parts.push(`replyTo=${s.replyTo}`);
  if (s.chainId) parts.push(`chainId=${s.chainId}`);
  if (s.hop !== undefined) parts.push(`hop=${s.hop}`);
  if (s.machineId) parts.push(`machineId=${s.machineId}`);
  if (s.manager) parts.push(`manager=${s.manager}`);
  if (s.provider) parts.push(`provider=${s.provider}`);
  if (s.webhook) parts.push(`webhook=${s.webhook}`);
  return parts.join(' ');
}

function formatLoopGuardTrip(lg: LoopGuardTrip): string {
  const detail =
    lg.tripped === 'hops'
      ? `tripped=hops hop=${lg.hop} limit=${lg.limit}`
      : `tripped=pair peer=${lg.peer} count=${lg.count} limit=${lg.limit}`;
  const session = lg.sessionKey ? ` session=${lg.sessionKey}` : '';
  if (lg.wouldLimit) {
    return `loop_guard: would_limit (observe mode, NOT stopped) ${detail}${session}`;
  }
  return `loop_guard: stopped ${detail}${session}`;
}

function formatMatchedCriteria(mc: NonNullable<RouteExplanation['matched'][number]['matchedCriteria']>): string {
  const parts: string[] = [];
  if (mc.sourceKind !== undefined) parts.push(`sourceKind=${mc.sourceKind}`);
  if (mc.provider !== undefined) parts.push(`provider=${mc.provider}`);
  if (mc.webhook !== undefined) parts.push(`webhook=${mc.webhook}`);
  if (mc.chainId !== undefined) parts.push(`chainId=${mc.chainId}`);
  if (mc.hop !== undefined) parts.push(`hop=${mc.hop}`);
  return parts.join(' ');
}

function formatFrontResolution(f: NonNullable<RouteExplanation['matched'][number]['front']>): string {
  const parts: string[] = [`outcome=${f.outcome}`, `session=${f.sessionKey}`];
  if (f.agent !== undefined) parts.push(`agent=${f.agent}`);
  if (f.reason !== undefined) parts.push(`reason=${f.reason}`);
  return parts.join(' ');
}

/** Human-readable notes printed to stderr alongside `aio explain` JSON output. */
export function formatExplainNotes(r: ExplainResult): string[] {
  const notes: string[] = [];
  if ('source' in r && r.source) {
    notes.push(`source: ${formatInputSource(r.source)}`);
  }
  if ('matched' in r && Array.isArray(r.matched)) {
    for (const m of r.matched) {
      if (m.matchedCriteria) {
        notes.push(`rule ${m.bindingId}: matchedCriteria ${formatMatchedCriteria(m.matchedCriteria)}`);
      }
      if (m.front) {
        notes.push(`rule ${m.bindingId}: front ${formatFrontResolution(m.front)}`);
      }
    }
  }
  if ('loopGuard' in r && r.loopGuard) {
    notes.push(formatLoopGuardTrip(r.loopGuard));
  }
  if ('links' in r) {
    for (const link of r.links) {
      if (link.loopGuard) {
        notes.push(`${link.inputId}: ${formatLoopGuardTrip(link.loopGuard)}`);
      }
    }
  }
  return notes;
}

async function explain(a: CliArgs): Promise<number> {
  const id = a.rest[0];
  if (!id) throw new ConfigError('usage: aio explain <inputId | operationId> [--chain]');
  const client = await hostClient(a);
  try {
    const r = await client.explain(id, a.values.chain === true ? { chain: true } : {});
    print(r);
    for (const note of formatExplainNotes(r)) console.error(note);
    return 0;
  } finally {
    client.close();
  }
}

/**
 * `aio backend …` (PB-3, PB-7): keys and state of the configured backends, with the host token. A new key
 * goes to stdout on a line of its own, this once; what to do with it goes to stderr. `--read`: the
 * backend's read key instead of its read-write one.
 */
async function backend(a: CliArgs): Promise<number> {
  const usage = 'usage: aio backend list | aio backend key <id> [--read] | aio backend rotate <id> [--read] | aio backend revoke <id> [--read] | aio backend forget <id>';
  const [sub, id, ...more] = a.rest;
  const subs = ['list', 'ls', 'key', 'rotate', 'revoke', 'forget'];
  if (!sub || !subs.includes(sub) || more.length) throw new ConfigError(usage);
  const list = sub === 'list' || sub === 'ls';
  if (list ? id !== undefined : !id) throw new ConfigError(usage);
  const read = a.values.read === true;
  // A level belongs to a key: list shows both, forget is about the backend.
  if (read && (list || sub === 'forget')) throw new ConfigError(usage);
  const { client, hello } = await hostClientHello(a);
  try {
    if (read) return await backendReadKey(client, hello.features ?? [], id!, sub === 'key' ? 'issue' : (sub as 'rotate' | 'revoke'));
    if (list) {
      print(await client.backendsList());
      return 0;
    }
    if (sub === 'forget') {
      const r = await client.backendsForget(id!);
      console.error(`backend ${r.backend} forgotten: ${r.items} queue item(s) and ${r.routes} conversation grant(s) removed, ${r.closed} connection(s) closed; its key is unchanged`);
      return 0;
    }
    if (sub === 'revoke') {
      const r = await client.backendsKey(id!, 'revoke');
      console.error(`backend ${r.backend} has no key now; ${r.closed} connection(s) closed`);
      return 0;
    }
    const r = await client.backendsKey(id!, sub === 'key' ? 'issue' : 'rotate');
    console.error(`key of backend ${r.backend} (key id ${r.keyId})${sub === 'rotate' ? `; the old key no longer works, ${r.closed} connection(s) closed` : ''}. It is shown this once: the daemon keeps only its SHA-256. Give it to the backend as its host.hello token.`);
    console.log(r.key);
    return 0;
  } finally {
    client.close();
  }
}

/**
 * `aio backend key|rotate|revoke <id> --read` (PB-7). A daemon from before read keys ignores the
 * level and would act on the read-write key: it is refused before any frame about a key is sent,
 * and an answer that is not about a read key prints no key.
 */
async function backendReadKey(client: LocalClient, features: readonly string[], id: string, op: 'issue' | 'rotate' | 'revoke'): Promise<number> {
  if (features.includes('backends') && !features.includes('backends.access')) {
    throw new ConfigError('this daemon does not know read keys (its host.hello lacks backends.access): restart it on this version first; nothing was changed');
  }
  const r = await client.backendsKey(id, op, 'read');
  if (r.access !== 'read') throw new Error(`the daemon did not answer about a read key (it does not know them): backend ${r.backend}'s READ-WRITE key was ${op === 'issue' ? 'issued' : op === 'rotate' ? 'rotated' : 'revoked'} instead. Nothing is printed; rotate it (aio backend rotate ${r.backend}) once the daemon runs this version`);
  if (op === 'revoke') {
    console.error(`backend ${r.backend} has no read key now; ${r.closed} read-only connection(s) closed (its read-write key is unchanged)`);
    return 0;
  }
  console.error(`read key of backend ${r.backend} (key id ${r.keyId})${op === 'rotate' ? `; the old read key no longer works, ${r.closed} read-only connection(s) closed` : ''}. It is shown this once: the daemon keeps only its SHA-256. It is a host.hello token that only observes: the backend's queue items (inbound.read), their media, and the history where the backend may read it. It cannot ack, send, edit or upload.`);
  console.log(r.key);
  return 0;
}

async function verify(a: CliArgs): Promise<number> {
  const ref = a.rest[0];
  if (!ref) throw new ConfigError('usage: aio verify <channelRef>   (channel:<channel>/<message id>)');
  const client = await hostClient(a);
  try {
    const r = await client.verify(ref);
    print(r);
    return r.found ? 0 : 1;
  } finally {
    client.close();
  }
}

/** The `test.replay` request `aio replay` sends, from its arguments. */
export function replayRequest(a: CliArgs): { inputId: string; times?: number } {
  const inputId = str(a, 'input') ?? a.rest[0];
  if (!inputId) throw new ConfigError('usage: aio replay --input <inputId> [--times N]');
  const times = str(a, 'times');
  return { inputId, ...(times !== undefined ? { times: Number(times) } : {}) };
}

async function replay(a: CliArgs): Promise<number> {
  const req = replayRequest(a);
  const client = await hostClient(a);
  try {
    print(await client.testReplay(req));
    return 0;
  } finally {
    client.close();
  }
}

/** The `test.fault` request `aio fault` sends, from its arguments. */
export function faultRequest(a: CliArgs): { action: 'drop-response' | 'clear' | 'list'; channel?: string; account?: string; conversation?: string; next?: number } {
  const [sub = 'list', ...more] = a.rest;
  const usage = 'usage: aio fault [list] | aio fault drop-response --channel <id> [--account <a>] [--conversation <c>] --next <N> | aio fault clear';
  if (more.length) throw new ConfigError(usage);
  if (sub === 'list' || sub === 'clear') return { action: sub };
  if (sub !== 'drop-response') throw new ConfigError(usage);
  const channel = need(a, 'channel');
  const next = str(a, 'next');
  if (next === undefined) throw new ConfigError(`${usage}\n(--next is required: how many sends)`);
  const account = str(a, 'account');
  const conversation = str(a, 'conversation');
  return {
    action: 'drop-response',
    channel,
    ...(account !== undefined ? { account } : {}),
    ...(conversation !== undefined ? { conversation } : {}),
    next: Number(next),
  };
}

async function fault(a: CliArgs): Promise<number> {
  const req = faultRequest(a);
  const client = await hostClient(a);
  try {
    print(await client.testFault(req));
    return 0;
  } finally {
    client.close();
  }
}

/**
 * `aio console-link`: ask the running daemon's console (with the host token)
 * for a one-time login link and print it. The console first proves it knows
 * the host token (`POST /api/console-proof`, an HMAC over a fresh challenge),
 * so the token is never sent to another listener on that port.
 */
async function consoleLink(a: CliArgs): Promise<number> {
  const socket = socketOf(a);
  const token = readTokenFile(tokenPath(socket));
  let url: string;
  try {
    url = readTokenFile(consoleUrlPath(socket));
  } catch {
    throw new DaemonUnavailable(`no console URL next to ${socket}: is \`aio serve\` running with the console enabled (config \`console\`)?`);
  }
  let res: Response;
  try {
    // The URL file may be stale and the port someone else's: the host token goes only to a listener that proves it knows it.
    const challenge = randomBytes(24).toString('base64url');
    const p = await fetch(`${url}/api/console-proof`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ challenge }) });
    const proof = p.ok ? ((await p.json().catch(() => ({}))) as { proof?: unknown }).proof : undefined;
    const want = Buffer.from(consoleProof(token, challenge));
    const got = Buffer.from(typeof proof === 'string' ? proof : '');
    if (got.length !== want.length || !timingSafeEqual(got, want))
      throw new CommandError('not_this_daemon', `${url} (from ${consoleUrlPath(socket)}) is not this daemon's console; the host token was not sent. Restart \`aio serve\` or check console.port`);
    res = await fetch(`${url}/api/login-link`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}' });
  } catch (e) {
    if (e instanceof CommandError) throw e;
    throw new DaemonUnavailable(`cannot reach the console at ${url}: ${(e as Error).message}`);
  }
  const body = (await res.json()) as { url?: string; expiresAt?: number; error?: { code: string; message: string } };
  if (!res.ok || !body.url) throw new CommandError(body.error?.code ?? 'failed', body.error?.message ?? `HTTP ${res.status}`);
  console.log(body.url);
  if (process.stderr.isTTY) console.error(`one-time login link; valid until ${new Date(body.expiresAt ?? 0).toLocaleTimeString()}`);
  return 0;
}

const COMMANDS: Record<string, (a: CliArgs) => Promise<number>> = { serve, attach, tui, input, sessions, watch, run: runCmd, send, tail, ack, redispatch, schedule, bindings, explain, verify, backend, replay, fault, 'console-link': consoleLink, console: consoleLink };

/**
 * A command a built-in harness kind adds (`HarnessModule.cli`; Claude Code's `tui-bridge`, which its
 * terminal UI starts), with the positional arguments after its name. The CLI's own commands come first.
 */
function kindCommand(a: CliArgs): ((a: CliArgs) => Promise<number>) | undefined {
  const run = builtinHarnesses.cliCommand(a.cmd);
  return run ? () => run({ argv: a.rest, env: process.env }) : undefined;
}

/**
 * A command a `use: "module"` harness instance's descriptor adds (`HarnessModule.cli`), found
 * through the config (`--config`, `$AIO_CONFIG`, `./aio.config.json`; a kind's helper gets the
 * daemon's as `TakeoverServices.config`): each such instance's module is imported, nothing is
 * built. After the CLI's own commands and the built-in kinds'. Two instances' modules adding the
 * name differently is a config error. A config that does not load adds none (`reason` says why).
 */
async function moduleKindCommand(a: CliArgs): Promise<{ run?: (a: CliArgs) => Promise<number>; reason?: string }> {
  let c;
  try {
    c = config(a, { channels: false });
  } catch (e) {
    if (e instanceof ConfigError) return { reason: e.message };
    throw e;
  }
  let found: { instance: string; run: (o: { argv: readonly string[]; env: Readonly<Record<string, string | undefined>> }) => Promise<number> } | undefined;
  for (const inst of Object.values(c.harnesses)) {
    if (inst.kind !== 'module') continue;
    const cli = await harnessModuleCommands({ name: inst.name, module: inst.launch as ModuleLaunch }).catch((e: Error) => {
      throw new ConfigError(e.message);
    });
    const run = cli?.[a.cmd];
    if (!run) continue;
    if (found && found.run !== run) throw new ConfigError(`harnesses.${inst.name}: cli ${JSON.stringify(a.cmd)}: harnesses.${found.instance} adds it too`);
    found = { instance: inst.name, run };
  }
  const run = found?.run;
  return run ? { run: () => run({ argv: a.rest, env: process.env }) } : {};
}

/** `argv` as CLI args for finding the config only (`--config`, `--env-file`), its other options left alone. */
function leniently(name: string, argv: string[]): CliArgs {
  try {
    const { values } = parseArgs({ args: argv, allowPositionals: true, strict: false, options: { config: { type: 'string' }, 'env-file': { type: 'string' } } });
    return { cmd: name, values: { config: typeof values.config === 'string' ? values.config : undefined, 'env-file': typeof values['env-file'] === 'string' ? values['env-file'] : undefined }, rest: [] };
  } catch {
    return { cmd: name, values: {}, rest: [] };
  }
}

/** The command name in `argv` (its first positional), read leniently: before its own options are known. */
function commandName(argv: string[]): string | undefined {
  try {
    return parseArgs({ args: argv, allowPositionals: true, strict: false, options: { config: { type: 'string' }, 'env-file': { type: 'string' }, socket: { type: 'string' } } }).positionals[0];
  } catch {
    return undefined;
  }
}

/**
 * Run a command a feature module adds (`ModuleManifest.cli`): its own options and the CLI's common
 * ones (`--config`, `--env-file`, `--socket`, `--help`) are parsed here, anything else is a usage error.
 */
async function runModuleCommand(name: string, c: ModuleCliCommand, argv: string[]): Promise<number> {
  const own = Object.fromEntries(Object.entries(c.options ?? {}).map(([k, t]) => [k, { type: t }])) as Record<string, { type: 'string' | 'boolean' }>;
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { config: { type: 'string' }, 'env-file': { type: 'string' }, socket: { type: 'string' }, help: { type: 'boolean', short: 'h' }, ...own } });
  } catch (e) {
    throw new ConfigError(`${name}: ${(e as Error).message}`);
  }
  const values = parsed.values as Record<string, string | boolean | undefined>;
  if (values.help) {
    console.log(`aio ${name} ${c.usage}\n\ncommon: ${CLI_COMMON_OPTIONS.filter((o) => o !== 'help').map((o) => `--${o}`).join(' ')}`);
    return 0;
  }
  const positionals = parsed.positionals.slice(1);
  const a: CliArgs = { cmd: name, values, rest: positionals };
  return c.run({ options: values, positionals, env: process.env, socket: () => socketOf(a) });
}

/**
 * A command a feature module of the config's `modules` entries adds (a third party's), found through
 * the config (`--config`, `$AIO_CONFIG`, `./aio.config.json`): its modules are imported, nothing runs.
 * A config that does not load adds none.
 */
async function configModuleCommand(name: string, argv: string[]): Promise<ModuleCliCommand | undefined> {
  let opts: LoadOptions = {};
  try {
    const { values } = parseArgs({ args: argv, allowPositionals: true, strict: false, options: { config: { type: 'string' }, 'env-file': { type: 'string' } } });
    opts = { ...(typeof values.config === 'string' ? { path: values.config } : {}), ...(typeof values['env-file'] === 'string' ? { envFile: values['env-file'] } : {}) };
  } catch {
    return undefined;
  }
  try {
    return (await loadConfigModules(opts)).moduleRegistry.cliCommand(name)?.command;
  } catch (e) {
    if (e instanceof ConfigError) return undefined;
    throw e;
  }
}

export async function main(argv: string[]): Promise<number> {
  // A feature module's command parses its own options (the CLI's parser does not know them).
  const name = commandName(argv);
  // The executor's operations: everything after `exec` is its own (options too), handed over as is.
  if (argv[0] === 'exec') return handOver(argv.slice(1));
  if (name === 'exec') throw new ConfigError('exec: put the options after `aio exec <op>` (they are the executor\'s)');
  if (name !== undefined && !(name in COMMANDS) && name !== 'help' && name !== 'e2e' && !builtinHarnesses.cliCommand(name)) {
    const c = builtinModules.cliCommand(name)?.command ?? (await configModuleCommand(name, argv));
    if (c) {
      // A harness module's command of the same name is a clash (the daemon refuses it at start too): never shadow it.
      const clash = await moduleKindCommand(leniently(name, argv)).catch((e: unknown) => {
        if (e instanceof ConfigError) return { run: undefined, reason: e.message };
        throw e;
      });
      if (clash.run) {
        console.error(`aio: command ${JSON.stringify(name)} is added both by a feature module and by a harness module of the config; rename one of them`);
        return 2;
      }
      return runModuleCommand(name, c, argv);
    }
  }
  const a = parseCli(argv);
  if (a.cmd === 'help') {
    console.log(USAGE);
    return 0;
  }
  if (a.cmd === 'e2e') {
    // The scenario runner left the daemon (docs/design/core-slimming §4 P0): it is @agents-io/daemon-e2e.
    console.error('aio e2e moved: run `pnpm e2e` from the repo root, or `aio-e2e` (packages/daemon-e2e), with the same options');
    return 2;
  }
  let f = COMMANDS[a.cmd] ?? kindCommand(a);
  let reason: string | undefined;
  if (!f) ({ run: f, reason } = await moduleKindCommand(a));
  if (!f) {
    console.error(`unknown command ${a.cmd}${reason !== undefined ? ` (no harness module's either: the config does not load: ${reason})` : ''}\n\n${USAGE}`);
    return 2;
  }
  return f(a);
}

/** Exit code for an error that ended a command. */
export function exitCodeFor(e: unknown): number {
  if (e instanceof ConfigError) return 2;
  if (e instanceof DaemonUnavailable || e instanceof TokenError) return 69;
  if (e instanceof CommandError && e.code === 'unauthorized') return 77;
  if (e instanceof CommandError && ['unknown_agent', 'not_task_agent', 'bad_cwd', 'bad_env', 'bad_run_id', 'invalid_frame', 'invalid', 'task_agent', 'unknown_agent', 'conflict', 'empty_input', 'bad_override', 'bad_input_id', 'bad_correlation', 'input_id_taken', 'unknown_backend', 'key_exists'].includes(e.code)) return 2;
  return 1;
}

/** Run the CLI and exit the process with its code (the `aio` bin). */
export function run(argv: string[]): void {
  // `aio exec`: this process becomes the executor where it can (exec.ts, `execve`); `main` runs it as a child.
  const execve = process.platform === 'win32' || typeof process.execve !== 'function' ? undefined : (file: string, args: string[], env: NodeJS.ProcessEnv) => process.execve!(file, args, env);
  (argv[0] === 'exec' ? handOver(argv.slice(1), execve ? { execve } : {}) : main(argv)).then(
    (code) => process.exit(code),
    (e: Error) => {
      const code = exitCodeFor(e);
      console.error(code === 1 && !(e instanceof CommandError) ? (e.stack ?? e.message) : `aio: ${e.message}`);
      process.exit(code);
    },
  );
}

const invoked = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : undefined;
if (invoked === import.meta.url) run(process.argv.slice(2));
