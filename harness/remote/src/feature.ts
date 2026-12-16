import { randomUUID } from 'node:crypto';
import { homedir, hostname } from 'node:os';
import { createConnection } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { Type } from '@sinclair/typebox';
import {
  authoritativeConversationId,
  badPaneStartupPolicy,
  canonicalHarnessKind,
  compareSemver,
  encodeFrame,
  execCid,
  EXEC_FEATURES,
  EXEC_QUERY_OPS,
  PaneStartupPolicySchema,
  parseSemver,
  PROTOCOL_VERSION,
  resolveSecretsDir,
  type AdminContext,
  type AdminRoute,
  type ExecObservedChild,
  type ExecPaneTab,
  type ExecPaneLabel,
  type ExecQueryOp,
  type ExecutorUpdatePolicy,
  type ExecutorVersionRelation,
  type ExecAgentTools,
  formatAgentTools,
  type HostSlotsStatus,
  type KernelContext,
  type KernelOutcome,
  SkillSetContent,
  type ListenerTlsConfig,
  type ModuleActionResult,
  type ModuleCliArgs,
  type ModuleManifest,
  type ModuleStopOptions,
  type Origin,
  type PaneStartupPolicy,
  type PlacementMachine,
  type PlacementMachineLimits,
  type PlacementMachineUpdate,
  type PlacementObserved,
  type ReplayProgress,
  type SessionAdoptArgs,
  type RenderedMessage,
  type ReplyRoute,
  type StartupProgress,
} from '@agents-io/protocol';
import { EnrollError, wsUrlOf, type MachineView, type WaitingJoin } from './enroll.js';
import { EXECUTORS_MODULE_ID, ExecutorHost, HARNESS_KIND_ALIASES, isObservedSubagent, UNTRUSTED_OBSERVE_WARNING, type ObservedView } from './host.js';
import { ExecutorListener, type ListenerOptions } from './listener.js';
import { placedAdapterId } from './ids.js';
import { adoptObservedSession, adoptabilityOf, chatAvailabilityOf, clearAutoAdopt, observeCli, observeCommand, reconcileAutoAdopt, reopenAdopted, type ObserveCommand } from './observe.js';
import { LocalChild, type LocalChildConfig, type LocalChildOptions } from './local.js';
import { formatMachineSkillSet, machineSkillSet, publishSkills, skillsCli, skillsConnect, skillSetView, SKILLS_USAGE, type SkillSetMachineView, type SkillsCommand } from './skills-cli.js';
import { LOCAL_MACHINE_NAME, RemoteHarness } from './session.js';

/*
 * The feature module `executors` (docs/design/host-executor §3, §4.1): off unless the config has
 * its section. It runs the listener (join endpoint and links) and answers the owner's commands:
 * `aio executor invite <name> [--approved]`, `approve <name>`, `reject <name>`, `revoke <name>`,
 * `list`. Those run in the CLI's process and reach the daemon through its local socket
 * (`module.connect`), so they act on the running host (an approval wakes the waiting join at once).
 *
 * The same approve and reject, one tap each, without the CLI (§4.1 step 3): a join that waits sends
 * the owner a card on their own chat (`ownerRoute`) with Approve and Reject buttons (`onAction`,
 * prefix `executors:`; only an owner's click counts, and only for the join the card showed), and
 * the console serves `GET /api/executors` and `POST /api/executors/:machine/approve|reject|revoke`
 * (the module's admin routes). The CLI stays the path that needs neither a channel nor a console.
 *
 * Not yet (§12.3 (3)): `rename`, `aio session move-machine`, the dialer for machines that listen.
 *
 * Terminal agents (docs/design/observe-only §2.3, §8.1): it keeps the machines' `observed` lists,
 * answers `aio observe [follow|adopt|forget]`, and reopens the adopted sessions at start
 * (`observe.ts`). An adopted terminal is a placed session (decision 68): its place is its machine's
 * observe instance (`@<machine>/observe-claude`), its agent the configured one that runs that harness
 * there, else the default agent; the adoption record says it follows a terminal, nothing else is its own.
 *
 * Session placement (docs/design/session-placement §1.2.3): it says which machines there are
 * (`ModuleInstance.placement`, the `machines` frame), from their rows, their last `hello` and their
 * last `observed` lists; `aio executor list --json` prints the `machines` answer. The name `local`
 * is the host's own machine (its local observe child): no invite may take it.
 *
 * Creating a session there (docs/design/session-placement §2.2, feature `session.create.place`):
 * the adapter of a session created on a machine's target (`placedAdapter`, `@<machine>/<target>`,
 * each session's directory its own) and the read-only question a create asks first
 * (`queryMachine`: `q { op: "place.check" }`, only to an executor that lists `query`).
 */

export { EXECUTORS_MODULE_ID } from './host.js';
export const DEFAULT_EXECUTORS_PORT = 7443;

/** `executors.local.pane` as written: the local executor's `pane` section (session-placement §5.3). */
export interface LocalPaneSection {
  default?: 'pane' | 'headless';
  server?: string;
  startTimeoutMs?: number;
  /** §5.7: the grace before a tab whose agent exited cleanly is closed (`false`: never). */
  closeExitedMs?: number | false;
  closeWaitMs?: number;
  /** Opt-in idle auto-close timeout in ms (10_000..86_400_000); off (`false`) by default. */
  closeIdleMs?: number | false;
  /** Opt-in soft cap on concurrently open host tabs (1..100); off (`false`) by default. */
  maxOpenTabs?: number | false;
  /** Machine-level policy for startup prompts shown in local pane-hosted sessions. */
  startupPolicy?: PaneStartupPolicy;
}

/** `executors` as written. */
export interface ExecutorsSection {
  enabled?: boolean;
  listen?: { host?: string; port?: number; tls?: ListenerTlsConfig };
  /** Put into invite links; default `http://<this host's name>:<port>` (or `https://` when `listen.tls` is configured). */
  publicUrl?: string;
  /**
   * This machine as an executor (`local`, docs/design/session-placement §5.3): `true` (or an object)
   * starts one `aio-exec` here over loopback, whose pane-only instances open sessions created on
   * `local` in a new herdr tab, and which observes this machine's terminal agents. Off by default.
   */
  local?: boolean | { pane?: LocalPaneSection; observe?: boolean };
  /**
   * Deprecated and ignored (decision 68): every bound terminal agent is followed as soon as it is
   * listed. `observe.adopt` is still accepted, with one warning at start, so configs that set it load.
   */
  observe?: {
    adopt?: unknown;
  };
  /** Executor self-update policy and bundle/mirror source (§2.2, §2.4). */
  update?: {
    policy?: ExecutorUpdatePolicy | Record<string, ExecutorUpdatePolicy>;
    bundle?: string;
    url?: string;
  };
}

/** `executors` resolved. */
export interface ExecutorsConfig {
  listen: { host: string; port: number; tls?: ListenerTlsConfig };
  publicUrl?: string;
  /** `executors.local` resolved: the child's directory, its pane-only instances and `pane` section. */
  local?: LocalChildConfig;
  /** Keys the config sets that no longer do anything; each is warned about once at start. */
  ignored?: string[];
  /** Resolved executor update policy and bundle/mirror settings. */
  update?: {
    policy: { default: ExecutorUpdatePolicy; perMachine: Record<string, ExecutorUpdatePolicy> };
    bundle?: string;
    url?: string;
  };
}

const Keys = {
  /** Where executors connect; default all interfaces, port 7443 (an internal network, §14 Q4). Optional `tls: { cert, key }` serves WSS (TLS 1.2+). */
  listen: Type.Optional(
    Type.Object(
      {
        host: Type.Optional(Type.String({ minLength: 1 })),
        port: Type.Optional(Type.Integer({ minimum: 0, maximum: 65535 })),
        tls: Type.Optional(
          Type.Object(
            {
              cert: Type.String({ minLength: 1 }),
              key: Type.String({ minLength: 1 }),
            },
            { additionalProperties: false },
          ),
        ),
      },
      { additionalProperties: false },
    ),
  ),
  /** The URL invite links carry (`http(s)://host[:port][/prefix]`): this listener as executors reach it. */
  publicUrl: Type.Optional(Type.String({ pattern: '^https?://[^/?#]+(/[^?#]*)?$' })),
  /** This machine as an executor (`local`): its herdr tabs, its terminal agents. Off by default. */
  local: Type.Optional(
    Type.Union([
      Type.Boolean(),
      Type.Object(
        {
          /** Default true: it also lists this machine's terminal agents a person started by hand (observe-only §8.4). */
          observe: Type.Optional(Type.Boolean()),
          pane: Type.Optional(
            Type.Object(
              {
                default: Type.Optional(Type.Union([Type.Literal('pane'), Type.Literal('headless')])),
                server: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
                startTimeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 600_000 })),
                /** docs/design/session-placement §5.7: the grace before a tab whose agent exited cleanly closes (`false`: never). */
                closeExitedMs: Type.Optional(Type.Union([Type.Integer({ minimum: 0, maximum: 3_600_000 }), Type.Literal(false)])),
                // At most 60 s: the host waits `PANE_CLOSE_WAIT_MS` for a close's answer, which must cover this wait.
                closeWaitMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 60_000 })),
                closeIdleMs: Type.Optional(Type.Union([Type.Integer({ minimum: 10_000, maximum: 86_400_000 }), Type.Literal(false)])),
                maxOpenTabs: Type.Optional(Type.Union([Type.Integer({ minimum: 1, maximum: 100 }), Type.Literal(false)])),
                startupPolicy: Type.Optional(PaneStartupPolicySchema),
              },
              { additionalProperties: false },
            ),
          ),
        },
        { additionalProperties: false },
      ),
    ]),
  ),
  /** Deprecated and ignored (decision 68): every bound terminal agent is followed as soon as it is listed; `adopt` is accepted with a warning. */
  observe: Type.Optional(
    Type.Object(
      {
        adopt: Type.Optional(Type.Unknown()),
      },
      { additionalProperties: false },
    ),
  ),
  /** Executor self-update policy (`offered` default) and optional portable bundle path or `https://` mirror URL. */
  update: Type.Optional(
    Type.Object(
      {
        policy: Type.Optional(
          Type.Union([
            Type.Literal('automatic'),
            Type.Literal('offered'),
            Type.Literal('pinned'),
            Type.Record(
              Type.String({ minLength: 1, maxLength: 128 }),
              Type.Union([Type.Literal('automatic'), Type.Literal('offered'), Type.Literal('pinned')]),
            ),
          ]),
        ),
        bundle: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
        url: Type.Optional(Type.String({ pattern: '^https://[^\\s]+$' })),
      },
      { additionalProperties: false },
    ),
  ),
};

/** What `aio executor …` sends (`module.connect`'s `hello`); `panes.clean` is `aio panes clean` (session-placement §5.7). */
export type ExecutorCommand =
  | { op: 'invite'; name: string; approved?: boolean }
  | { op: 'approve'; name: string }
  | { op: 'reject'; name: string }
  | { op: 'revoke'; name: string }
  | { op: 'list' }
  | { op: 'update'; name?: string; all?: boolean; force?: boolean; retry?: boolean; wait?: boolean; timeoutMs?: number }
  | { op: 'panes.clean'; machine?: string; dryRun?: boolean; force?: boolean; unknown?: boolean };

/** What `aio executor list` shows of a machine: its row, whether it is connected, what its last `hello` said it drives and where, and whether it opens herdr tabs. */
export type MachineListEntry = MachineView & {
  live: boolean;
  connectionState?: 'connected' | 'starting' | 'away';
  startup?: StartupProgress;
  wsUrl?: string;
  kinds?: string[];
  defaultCwd?: string;
  pane?: { state: string; default: 'pane' | 'headless' };
  version?: string;
  versionRelation?: ExecutorVersionRelation;
  update?: PlacementMachineUpdate;
  /** What its executor keeps for the agents there, as its last `hello` said: the aio skill per target, and `aio`. */
  agentTools?: ExecAgentTools;
  limits?: PlacementMachineLimits;
  activeHarnesses?: number;
  /** Feature `skills`: which version of the host's skill set its executor has (`aio skills list` has the detail). */
  skills?: SkillSetMachineView;
};

/** One per-machine result item from `aio executor update` / `POST /api/executors/[:machine]/update`. */
export interface UpdateMachineOutcome {
  machine: string;
  action: 'updated' | 'started' | 'skipped' | 'failed' | 'rolled_back' | 'timeout';
  reason?: string;
  code?: string;
  fromVersion?: string;
  toVersion?: string;
  quarantinedVersion?: string;
}

/** The approve card's button ids: `executors:<approve|reject>:<machineId>:<joinedAt>` (the join it shows). */
export const EXECUTORS_ACTION_PREFIX = 'executors:';

/** What the console's routes and the card's buttons act through: the running module's (per kernel context, never a module-level singleton). */
const running = new WeakMap<
  KernelContext,
  {
    act(op: 'approve' | 'reject' | 'revoke', name: string, by: string): unknown;
    list(): unknown;
    update(name: string | undefined, opts: { all?: boolean; force?: boolean; retry?: boolean; wait?: boolean; timeoutMs?: number }): Promise<{ ok: boolean; exitCode: number; code?: string; message?: string; items?: UpdateMachineOutcome[]; item?: UpdateMachineOutcome }>;
    /** Feature `skills`: the host's skill set and each machine's version (`aio skills list`); publish one. */
    skills(): unknown;
    publishSkills(raw: unknown, by: string): KernelOutcome;
  }
>();

const Machines = Type.Array(Type.Record(Type.String(), Type.Unknown()));
const Answer = Type.Record(Type.String(), Type.Unknown());
const UpdateBody = Type.Optional(
  Type.Object(
    {
      force: Type.Optional(Type.Boolean()),
      retry: Type.Optional(Type.Boolean()),
      wait: Type.Optional(Type.Boolean()),
      timeoutMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 3_600_000 })),
    },
    { additionalProperties: false },
  ),
);

/** The console's part (`ModuleManifest.admin`): the machines, and the owner's approve/reject/revoke/update controls. */
const consoleRoutes: AdminRoute[] = [
  { method: 'GET', path: '/api/executors', status: 200, response: Machines, handle: (_req, ctx) => withRunning(ctx, (m) => m.list()) },
  // Feature `skills`: the host's skill set, and the owner publishing one (`{ skills: [{ name, files: [{ path, text }] }] }`, as `aio skills publish` reads a folder).
  { method: 'GET', path: '/api/executors/skills', status: 200, response: Answer, handle: (_req, ctx) => withRunning(ctx, (m) => m.skills()) },
  {
    method: 'POST',
    path: '/api/executors/skills',
    status: 200,
    body: SkillSetContent,
    response: Answer,
    handle: (req, ctx) => {
      const m = ctx.kernel ? running.get(ctx.kernel) : undefined;
      if (!m) return { status: 503, body: { error: { code: 'unavailable', message: 'the executors module is not running' } } };
      const r = m.publishSkills(req.body, 'owner (console)');
      return r.ok ? { status: 200, body: r.value } : { status: 400, body: { error: { code: r.code, message: r.message } } };
    },
  },
  ...(['approve', 'reject', 'revoke'] as const).map(
    (op): AdminRoute => ({ method: 'POST', path: `/api/executors/:machine/${op}`, status: 200, response: Answer, handle: (req, ctx) => withRunning(ctx, (m) => m.act(op, req.params.machine ?? '', 'owner (console)')) }),
  ),
  {
    method: 'POST',
    path: '/api/executors/update',
    status: 200,
    body: UpdateBody,
    response: Answer,
    handle: (req, ctx) => handleUpdateRoute(ctx, undefined, req.body, true),
  },
  {
    method: 'POST',
    path: '/api/executors/:machine/update',
    status: 200,
    body: UpdateBody,
    response: Answer,
    handle: (req, ctx) => handleUpdateRoute(ctx, req.params.machine ?? '', req.body, false),
  },
];

async function handleUpdateRoute(
  ctx: AdminContext,
  machine: string | undefined,
  rawBody: unknown,
  all: boolean,
): Promise<{ status: number; body: unknown }> {
  const m = ctx.kernel ? running.get(ctx.kernel) : undefined;
  if (!m) return { status: 503, body: { error: { code: 'unavailable', message: 'the executors module is not running' } } };
  const b = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as { force?: boolean; retry?: boolean; wait?: boolean; timeoutMs?: number };
  const res = await m.update(machine, {
    all,
    ...(b.force ? { force: true } : {}),
    ...(b.retry ? { retry: true } : {}),
    ...(b.wait ? { wait: true } : {}),
    ...(b.timeoutMs !== undefined ? { timeoutMs: b.timeoutMs } : {}),
  });
  if (res.ok) {
    return { status: 200, body: all ? { ok: true, items: res.items ?? [] } : (res.item ?? { ok: true }) };
  }
  const status =
    res.code === 'unknown_machine'
      ? 404
      : res.code === 'timeout'
        ? 504
        : res.code === 'failed' || res.code === 'rolled_back'
          ? 500
          : 409;
  return { status, body: { error: { code: res.code ?? 'update_failed', message: res.message ?? 'executor update failed' }, ...(res.items ? { items: res.items } : {}), ...(res.item ? { item: res.item } : {}) } };
}

function withRunning(ctx: AdminContext, fn: (m: NonNullable<ReturnType<typeof running.get>>) => unknown): { status: number; body: unknown } {
  const m = ctx.kernel ? running.get(ctx.kernel) : undefined;
  if (!m) return { status: 503, body: { error: { code: 'unavailable', message: 'the executors module is not running' } } };
  try {
    return { status: 200, body: fn(m) };
  } catch (e) {
    if (!(e instanceof EnrollError)) throw e;
    return { status: e.code === 'unknown_machine' ? 404 : 409, body: { error: { code: e.code, message: e.message } } };
  }
}

export const executorsModule: ModuleManifest<ExecutorsConfig> = {
  id: EXECUTORS_MODULE_ID,
  kind: 'feature',
  needs: ['kernel:db', 'kernel:owner', 'kernel:ownerRoute', 'kernel:send', 'kernel:channelFor', 'kernel:sessions'],
  admin: { routes: consoleRoutes },
  // A tenant's machines join the host's shared executor listener (docs/design/tenants §4.4): the host sets `listen` and `publicUrl`.
  tenantSafe: true,
  config: {
    section: 'executors',
    schema: Keys,
    defaultEnabled: false,
    resolve: (raw, ctx) => {
      const s = (raw ?? {}) as Omit<ExecutorsSection, 'enabled'>;
      if (ctx.tenant && !ctx.tenant.local) {
        // TN-3: the listener and local executor belong to the host; a non-local tenant uses the host's shared mux.
        for (const k of ['listen', 'publicUrl', 'local'] as const) {
          if (s[k] !== undefined) ctx.fail(`${ctx.where}.${k}: the host sets a tenant's executor listener and local executor (TN-3: tenant ${ctx.tenant.name} is not in tenants.local)`);
        }
        if (s.update?.bundle !== undefined) {
          ctx.fail(`${ctx.where}.update.bundle: a non-local tenant cannot read host bundle paths (TN-3)`);
        }
      }
      const local = s.local ? localChildConfig(s.local === true ? {} : s.local, ctx) : undefined;
      const ignored = s.observe?.adopt !== undefined ? [`${ctx.where}.observe.adopt`] : [];
      let update: ExecutorsConfig['update'];
      if (s.update !== undefined) {
        const rawPolicy = s.update.policy;
        const policy: NonNullable<ExecutorsConfig['update']>['policy'] =
          typeof rawPolicy === 'string'
            ? { default: rawPolicy, perMachine: {} }
            : rawPolicy && typeof rawPolicy === 'object'
              ? { default: rawPolicy['*'] ?? 'offered', perMachine: Object.fromEntries(Object.entries(rawPolicy).filter(([k]) => k !== '*')) }
              : { default: 'offered', perMachine: {} };
        let url: string | undefined;
        if (s.update.url !== undefined) {
          let parsedUrl: URL | undefined;
          try {
            parsedUrl = new URL(s.update.url);
          } catch {
            ctx.fail(`${ctx.where}.update.url: invalid URL`);
          }
          if (!parsedUrl || parsedUrl.protocol !== 'https:') {
            ctx.fail(`${ctx.where}.update.url: must use https://`);
          }
          url = s.update.url;
        }
        const bundle = s.update.bundle !== undefined ? ctx.path(s.update.bundle) : undefined;
        update = { policy, ...(bundle !== undefined ? { bundle } : {}), ...(url !== undefined ? { url } : {}) };
      }
      let tls: ListenerTlsConfig | undefined;
      if (s.listen?.tls !== undefined) {
        if (s.publicUrl && !s.publicUrl.startsWith('https://')) {
          ctx.fail(`${ctx.where}.publicUrl: must use https:// when ${ctx.where}.listen.tls is configured`);
        }
        tls = {
          cert: ctx.path(s.listen.tls.cert),
          key: ctx.path(s.listen.tls.key),
        };
      }
      return {
        listen: {
          host: s.listen?.host ?? '0.0.0.0',
          port: s.listen?.port ?? DEFAULT_EXECUTORS_PORT,
          ...(tls ? { tls } : {}),
        },
        ...(s.publicUrl ? { publicUrl: s.publicUrl.replace(/\/+$/, '') } : {}),
        ...(local ? { local } : {}),
        ...(ignored.length ? { ignored } : {}),
        ...(update ? { update } : {}),
      };
    },
  },
  cli: {
    executor: {
      usage: 'invite <machine> [--approved] | approve <machine> | reject <machine> | revoke <machine> | list [--json] | update <machine>|--all [--force] [--retry] [--wait] [--timeout <dur>] [--json]   (machines whose executor, aio exec on that machine, runs this daemon\'s remote harnesses)',
      options: { approved: 'boolean', json: 'boolean', all: 'boolean', force: 'boolean', retry: 'boolean', wait: 'boolean', timeout: 'string' },
      run: (a) => executorCli(a),
    },
    skills: {
      usage: `${SKILLS_USAGE.replace(/^usage: aio skills /, '')}   (the skill set of this host: every executor installs it where it installs the aio skill, keeps it current and removes what leaves it)`,
      options: { json: 'boolean' },
      run: (a) => skillsCli(a, (socket, cmd) => ask(socket, cmd)),
    },
    panes: {
      usage: 'clean [--on <machine>] [--dry-run] [--unknown] [--force] [--json]   (the herdr tabs agents-io opened on the executors\' machines: close those whose agent ended or whose session is archived)',
      options: { on: 'string', 'dry-run': 'boolean', unknown: 'boolean', force: 'boolean', json: 'boolean' },
      run: (a) => panesCli(a),
    },
    observe: {
      usage: "[--machine <m>] [--json] | follow <#|ref> | adopt <#|ref> [--json] | forget <session> [--json]   (terminal agents started by hand on an executor's machine: list them (--json prints { entries, warnings } with bound/adoptability predicate fields), follow or adopt one)",
      options: { machine: 'string', json: 'boolean' },
      run: (a) => observeCli(a, (socket, cmd) => ask(socket, cmd)),
    },
  },
  setup: (kernel, cfg) => executorsInstance(kernel, cfg),
};

/**
 * The module with a way to start `aio-exec` on this machine (`executors.local`): the daemon gives it
 * (its `aio exec` route finds the program); `executorsModule` alone starts no local executor.
 */
export function executorsModuleWith(local: LocalChildOptions): ModuleManifest<ExecutorsConfig> {
  return { ...executorsModule, setup: (kernel, cfg) => executorsInstance(kernel, cfg, {}, local) };
}

/**
 * `executors.local` resolved (session-placement §5.3): the child's directory (`<dataDir>/local-exec`)
 * and one pane-only instance per Claude Code instance of the host's config (`ctx.harnesses`, the
 * instances as resolved), of the same name, so the tab gets what the headless session of that name
 * gets: its executable, config directory, settings, setting sources, plugins, extra directories,
 * MCP servers, skills, extra arguments, `run`, profiles and `env` (a `null` kept: it unsets there
 * too), paths made absolute. An `"env:NAME"` stays a reference (no value is written to the child's
 * config); a variable it names that the daemon has only from its env file goes into the child's
 * environment (`childEnv`). The older `harness` block's (or no block's) Claude Code instance is
 * taken too, with the env-file keys its headless session gets (`ANTHROPIC_*`, `CLAUDE_*`, proxies).
 * Codex comes with pane step 4.
 */
function localChildConfig(s: { pane?: LocalPaneSection; observe?: boolean }, ctx: Parameters<NonNullable<ModuleManifest<ExecutorsConfig>['config']>['resolve']>[1]): LocalChildConfig {
  const dataDir = ctx.valueAt('dataDir');
  const resolvedDataDir = ctx.path(typeof dataDir === 'string' ? dataDir : join(homedir(), '.agents-io', 'aio'));
  const dir = join(resolvedDataDir, 'local-exec');
  const defaultSecretsDir = join(resolvedDataDir, 'secrets');
  const written = ctx.valueAt('harnesses') as Record<string, Record<string, unknown> | undefined> | undefined;
  const instances: Record<string, Record<string, unknown>> = {};
  const childEnv: Record<string, string> = {};
  /** The daemon's own environment lacks it (it came from the env file): the child needs it to resolve the same value. */
  const toChild = (name: string) => {
    const v = ctx.env[name];
    if (v !== undefined && process.env[name] !== v) childEnv[name] = v;
  };
  const refs = (v: unknown): void => {
    if (typeof v === 'string') {
      if (/^env:[A-Za-z_][A-Za-z0-9_]*$/.test(v)) toChild(v.slice(4));
    } else if (Array.isArray(v)) v.forEach(refs);
    else if (v && typeof v === 'object') Object.values(v).forEach(refs);
  };
  const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined);
  const pathish = (p: string) => p.startsWith('~') || p.startsWith('.') || p.includes('/');
  const paths = (v: unknown) => (Array.isArray(v) ? v.map((p) => (typeof p === 'string' ? ctx.path(p) : p)) : undefined);
  const runOf = (run: unknown) => {
    const r = run && typeof run === 'object' ? (run as Record<string, unknown>) : undefined;
    return { ...(str(r?.model) ? { model: str(r!.model) } : {}), ...(str(r?.effort) ? { effort: str(r!.effort) } : {}) };
  };
  const PANE_KINDS = new Set(['claude-code', 'codex', 'acp']);
  const basePane = (use: string, e: Record<string, unknown>, exe?: string): Record<string, unknown> => {
    const run = runOf(e.run);
    const out: Record<string, unknown> = {
      use,
      mode: 'pane',
      ...(exe ? { executable: pathish(exe) ? ctx.path(exe) : exe } : {}),
      ...(Object.keys(run).length ? { run } : {}),
      ...(e.profiles && typeof e.profiles === 'object' ? { profiles: e.profiles } : {}),
    };
    if (e.env && typeof e.env === 'object') out.env = { ...(e.env as Record<string, string | null>) };
    if (e.credentials && typeof e.credentials === 'object' && !Array.isArray(e.credentials)) {
      const creds = e.credentials as Record<string, unknown>;
      const explicitStore = str(creds.storeDir);
      const storeDir = resolveSecretsDir({
        ...(explicitStore ? { dir: ctx.path(explicitStore) } : {}),
        env: ctx.env,
        fallbackDir: defaultSecretsDir,
      });
      out.credentials = { ...creds, storeDir };
    }
    return out;
  };
  if (written) {
    for (const [name, e] of Object.entries(written)) {
      if (!e || typeof e.use !== 'string' || !PANE_KINDS.has(e.use) || name.startsWith('observe-') || name.startsWith('@') || !ctx.harnesses.includes(name)) continue;
      const out = basePane(e.use, e, e.use === 'acp' ? undefined : str(e.executable));
      if (e.use === 'claude-code') {
        if (str(e.configDir)) out.configDir = ctx.path(str(e.configDir)!);
        if (e.settings !== undefined) out.settings = typeof e.settings === 'string' ? ctx.path(e.settings) : e.settings;
        for (const k of ['settingSources', 'mcpServers', 'skills', 'extraArgs'] as const) if (e[k] !== undefined) out[k] = e[k];
        for (const k of ['plugins', 'additionalDirectories'] as const) if (paths(e[k])) out[k] = paths(e[k]);
      } else if (e.use === 'codex') {
        if (str(e.home)) out.home = ctx.path(str(e.home)!);
        for (const k of ['config', 'enable', 'disable'] as const) if (e[k] !== undefined) out[k] = e[k];
      } else if (e.use === 'acp') {
        const cmd = str(e.command);
        if (cmd) out.command = pathish(cmd) ? ctx.path(cmd) : cmd;
        for (const k of ['args', 'flavor', 'displayName', 'planMode', 'compact'] as const) if (e[k] !== undefined) out[k] = e[k];
      }
      refs(out);
      instances[name] = out;
    }
  } else {
    // The older form (one instance per kind, named after it), or no block at all (Claude Code is the default kind).
    const block = ctx.valueAt('harness') as Record<string, unknown> | undefined;
    let hasLegacy = false;
    if (ctx.harnesses.includes('claude-code')) {
      const sec = (block?.['claude-code'] ?? {}) as Record<string, unknown>;
      const out = basePane('claude-code', sec, str(sec.claudePath));
      refs(out);
      instances['claude-code'] = out;
      for (const k of Object.keys(ctx.env)) if (/^(ANTHROPIC_|CLAUDE_)/.test(k)) toChild(k);
      hasLegacy = true;
    }
    if (ctx.harnesses.includes('codex')) {
      const sec = (block?.['codex'] ?? {}) as Record<string, unknown>;
      const out = basePane('codex', sec, str(sec.bin));
      refs(out);
      instances['codex'] = out;
      for (const k of Object.keys(ctx.env)) if (/^(OPENAI_|CODEX_)/.test(k)) toChild(k);
      hasLegacy = true;
    }
    if (hasLegacy) {
      for (const k of Object.keys(ctx.env)) if (/^(HTTPS?_PROXY|NO_PROXY)$/.test(k)) toChild(k);
    }
  }
  // Feature `models`: the daemon's own resolver (its `models` section) resolves this machine's names in a tab too, in the child.
  const models = ctx.valueAt('models') as LocalChildConfig['models'] | undefined;
  // Launch material (PL-12): the daemon's section, for this machine's panes in the child (only when it has one; the file's `~/` expanded here).
  const launch = ctx.valueAt('launchMaterial') as LocalChildConfig['launchMaterial'] | undefined;
  if (s.pane?.startupPolicy) {
    const bad = badPaneStartupPolicy(s.pane.startupPolicy);
    if (bad) ctx.fail(`executors.local.pane.startupPolicy: ${bad}`);
  }
  return {
    dir,
    instances,
    ...(s.pane ? { pane: { ...s.pane } } : {}),
    ...(s.observe === false ? { observe: false } : {}),
    ...(Object.keys(childEnv).length ? { childEnv } : {}),
    ...(models && typeof models === 'object' && Array.isArray(models.list) && Array.isArray(models.resolve) ? { models: { list: [...models.list], resolve: [...models.resolve], ...(typeof models.timeoutMs === 'number' ? { timeoutMs: models.timeoutMs } : {}) } } : {}),
    ...(launch && typeof launch === 'object'
      ? {
          launchMaterial: {
            ...(Array.isArray(launch.command) ? { command: [...launch.command] } : {}),
            ...(typeof launch.file === 'string' ? { file: ctx.path(launch.file) } : {}),
            ...(typeof launch.timeoutMs === 'number' ? { timeoutMs: launch.timeoutMs } : {}),
            ...(launch.onFail === 'skip' || launch.onFail === 'refuse' ? { onFail: launch.onFail } : {}),
          },
        }
      : {}),
  };
}

/**
 * The release this host's keeper is handing over to, read from its status (EU-7): an `update` past staging
 * (`prewarming` or `handing_over`) whose spare slot holds a newer, unquarantined version. The keeper's
 * layout puts the slots side by side (`<slotsDir>/a`, `<slotsDir>/b`), so the spare's root is the sibling
 * of this release's own root; `undefined` when this release does not run from a slot.
 */
export function nextReleaseOf(
  status: HostSlotsStatus | undefined,
  ownRoot: string | undefined,
): { releaseRoot: string; version: string } | undefined {
  if (!status || !ownRoot || status.op !== 'update') return undefined;
  if (status.state !== 'prewarming' && status.state !== 'handing_over') return undefined;
  const active = status.activeSlot;
  if (!active || basename(ownRoot) !== active) return undefined;
  const spare = active === 'a' ? 'b' : 'a';
  const next = status.slots[spare];
  const own = status.slots[active];
  if (!next || !own || !parseSemver(next.version) || !parseSemver(own.version)) return undefined;
  if (compareSemver(next.version, own.version) <= 0) return undefined;
  if (status.failed.some((f) => f.version === next.version)) return undefined;
  return { releaseRoot: join(dirname(ownRoot), spare), version: next.version };
}

/** The module's instance; `listener` options for tests; `local`: how to start `aio-exec` here (`executors.local`). */
export function executorsInstance(kernel: KernelContext, cfg: ExecutorsConfig, o: Partial<ListenerOptions> = {}, localOptions?: LocalChildOptions) {
  let host: ExecutorHost | undefined;
  let listener: ExecutorListener | undefined;
  let url: string | undefined;
  let local: LocalChild | undefined;
  let localListen: { url: string } | { host: string; port: number; tls?: boolean } | undefined;
  let observeReady = false;
  let unfollowSlots: (() => void) | undefined;
  const reconcile = (machineId?: string) => {
    if (!host || !observeReady || kernel.stopping()) return;
    reconcileAutoAdopt(kernel, host, machineId);
  };
  const cards = new ApproveCards(kernel, () => host);
  /** Every approve, reject and revoke, whoever asked (CLI, console, card): the card shows the answer. */
  const act = (op: 'approve' | 'reject' | 'revoke', name: string, by: string): unknown => {
    if (!host) throw new EnrollError('unavailable', 'the executors module is not running');
    const before = host.machine(name);
    const waiting = before ? host.enroll.waitingJoin(before.machine_id) : undefined;
    // `aio executor approve local` after a revoke: this machine's own executor (`executors.local`) is let in again, and started now when configured.
    if (op === 'approve' && name === LOCAL_MACHINE_NAME && !waiting) {
      const again = host.enroll.reenableLocal(name, hostname(), by);
      if (again) {
        const started = local && localListen ? local.start(host, localListen) : false;
        host.notifyApproved(again.machineId);
        return { ...again, local: started ? 'started' : cfg.local ? 'not_started' : 'off' };
      }
    }
    const r = op === 'approve' ? host.enroll.approve(name, by) : op === 'reject' ? host.enroll.reject(name, by) : host.revoke(name, by);
    if (op === 'approve') {
      const approved = host.machine(name);
      if (approved) host.notifyApproved(approved.machine_id);
    }
    // Revoking this machine's own executor stops it now (it would only be refused); `approve local` starts it again.
    if (op === 'revoke' && name === LOCAL_MACHINE_NAME && local && cfg.local && localOptions) {
      const old = local;
      local = new LocalChild(cfg.local, localOptions, (l, m) => kernel.log(l, m));
      void old.stop().catch(() => {});
    }
    if (waiting && op !== 'revoke') cards.answered(waiting, op === 'approve' ? `Approved by ${by}.` : `Rejected by ${by}; the same link works for the right machine.`);
    return r;
  };
  return {
    hooks: {
      onAction: { prefix: EXECUTORS_ACTION_PREFIX, handle: (a: { actionId: string; origin: Origin }) => cards.click(a, act) },
    },
    start: async () => {
      for (const key of cfg.ignored ?? []) {
        kernel.log('warn', `${key} is ignored: every bound terminal agent is followed as soon as it is listed (decision 68); remove it from the config`);
      }
      host = ExecutorHost.of(kernel.db, {
        events: (k: string, from: number) => kernel.events(k, from),
        ...(kernel.internalBlobs ? { internalBlobs: kernel.internalBlobs } : {}),
        putBlob: (bytes: Uint8Array, meta: { mime: string }) => kernel.blobs.put(bytes, meta),
      });
      host.setReachCallbacks({
        ...(kernel.agentRpc ? { agentRpc: kernel.agentRpc } : {}),
        ...(kernel.mintSessionToken && kernel.bindSessionTokenEsid && kernel.hasActiveSessionToken && kernel.revokeMachineTokens && kernel.revokeBindingTokens
          ? {
              sessionTokens: {
                mintSessionToken: kernel.mintSessionToken,
                bindSessionTokenEsid: kernel.bindSessionTokenEsid,
                hasActiveSessionToken: kernel.hasActiveSessionToken,
                revokeMachineTokens: kernel.revokeMachineTokens,
                revokeBindingTokens: kernel.revokeBindingTokens,
              },
            }
          : {}),
        onBecameLive: (machineId) => {
          kernel.retryDeferredListen?.();
          if (!kernel.stopping() && observeReady) {
            reopenAdopted(kernel, host!, machineId);
            reconcile(machineId);
          }
        },
      });
      host.stopping = false;
      host.onObserved = (machineId) => reconcile(machineId);
      host.configureUpdate({
        ...(kernel.release?.version ? { version: kernel.release.version } : {}),
        ...(kernel.release?.root ? { releaseRoot: kernel.release.root } : {}),
        ...(kernel.release?.dataDir ? { dataDir: kernel.release.dataDir } : {}),
        ...(cfg.update?.bundle ? { explicitBundle: cfg.update.bundle } : {}),
        ...(cfg.update?.url ? { url: cfg.update.url } : {}),
        ...(cfg.update?.policy ? { policy: cfg.update.policy } : {}),
      });
      host.joinWaiting = (j) => void cards.send(j);
      // The release the keeper is handing over to is staged by the executors meanwhile (EU-7).
      const followNext = (status: HostSlotsStatus | undefined) => host?.setNextRelease(nextReleaseOf(status, kernel.release?.root));
      unfollowSlots?.();
      unfollowSlots = kernel.slots?.onChange(followNext);
      followNext(kernel.slots?.status());
      running.set(kernel, {
        act,
        list: () => listMachines(host!),
        update: (name, opts) => updateCommand(host!, name, opts),
        skills: () => skillSetView(host!),
        publishSkills: (raw, by) => publishSkills(host!, raw, by),
      });
      // The module's log, also when a remote harness's open created the host first.
      host.log = (l, m, d) => kernel.log(l, m, d);
      host.audit = (machineId, what, data) => {
        try {
          kernel.appendNative(`executors:${machineId || 'unknown'}`, { name: `executors.${what}`, native: data, level: 'debug', audience: 'internal', visibility: 'operators' });
        } catch {
          // an audit row that cannot be written does not stop the link
        }
      };
      listener = new ExecutorListener(host, { ...cfg.listen, ...o });
      const handle = kernel.http?.mount('executors', '/executor', listener.mountHandler());
      let listenTarget: { url: string } | { host: string; port: number; tls?: boolean } | undefined;
      if (handle) {
        listener.attachMount(handle);
        url = handle.baseUrl;
        listenTarget = { url: handle.localUrl };
        host.publicUrl = url;
        kernel.log('info', `executors: mounted on shared listener; invite links use ${url} (${wsUrlOf(url)}) (host ${host.hostId}, epoch ${host.hostEpoch})`);
      } else if (kernel.http?.nonLocal) {
        throw new Error('no shared executor listener configured on host');
      } else {
        const a = await listener.listen();
        const scheme = cfg.listen.tls ? 'https' : 'http';
        url = cfg.publicUrl ?? `${scheme}://${hostname()}:${a.port}`;
        listenTarget = { host: cfg.listen.host, port: a.port, ...(cfg.listen.tls ? { tls: true } : {}) };
        host.publicUrl = url;
        kernel.log('info', `executors: listening on ${a.address}:${a.port}${cfg.listen.tls ? ' (TLS)' : ''}; invite links use ${url} (${wsUrlOf(url)}) (host ${host.hostId}, epoch ${host.hostEpoch})`);
      }
      // Feature `session.placement`: `local` is this host's own machine. One enrolled under that name before it was reserved,
      // on another host, would be shown as this one: say so once, with the way out.
      const named = host.enroll.list().find((m) => m.name === LOCAL_MACHINE_NAME && m.state !== 'revoked');
      if (named?.hostname && named.hostname !== hostname())
        kernel.log('warn', `executors: the machine named ${LOCAL_MACHINE_NAME} runs on ${named.hostname}, but ${LOCAL_MACHINE_NAME} is this host's own machine: placement shows its sessions and agents as this host's. Revoke it (aio executor revoke ${LOCAL_MACHINE_NAME}) and invite it under another name`);
      // Terminal agents are followed once the listener and `publicUrl` are ready, before starting the local executor or reconciling stored lists.
      const h = host;
      // Bindings of adopted terminals from before they ran on their machine's placed adapter (the agent `observe`) move to it, esid and native id kept.
      h.rebindAdoptions(placedAdapterId);
      observeReady = true;
      // This machine as an executor (`executors.local`, session-placement §5.3): its herdr tabs, its terminal agents.
      if (cfg.local && listenTarget) {
        if (!localOptions) kernel.log('info', 'executors.local: this daemon cannot start aio-exec itself here, so this machine opens no herdr tabs');
        else {
          local = new LocalChild(cfg.local, localOptions, (l, m) => kernel.log(l, m));
          localListen = listenTarget;
          try {
            local.start(host, localListen);
          } catch (e) {
            kernel.log('warn', `executors.local: the local executor did not start: ${(e as Error).message}`);
          }
        }
      }
      // Terminal agents adopted from the machines' lists are placed sessions on their machine's observe instance, `@<machine>/<observe-instance>` (observe-only §2.3).
      if (observeReady && !kernel.stopping()) {
        reopenAdopted(kernel, h);
        reconcile();
      }
    },
    prepareHandover: async () => {
      await local?.stop();
      local = undefined;
    },
    stop: async (o?: ModuleStopOptions) => {
      observeReady = false;
      unfollowSlots?.();
      unfollowSlots = undefined;
      clearAutoAdopt(kernel);
      running.delete(kernel);
      await local?.stop();
      local = undefined;
      await host?.stop(o);
      if (host) {
        host.publicUrl = undefined;
        host.joinWaiting = () => {};
        host.onObserved = () => {};
      }
      await listener?.close(o);
    },
    status: () => (host ? { url, ...(url ? { wsUrl: wsUrlOf(url) } : {}), ...host.status() } : undefined),
    replayProgress: (): ReplayProgress => (host ? host.replayProgress() : { eventsApplied: 0, queuedEvents: 0, unackedBytes: 0 }),
    // Feature `session.placement`: the approved machines, for the `machines` frame (the kernel lists `local` first);
    // feature `session.create.place`: a session's adapter on one of them, and the questions a create asks first.
    placement: {
      machines: () => (host ? placementMachines(host) : []),
      paneLabel: (machine: string, key: string, instance: string, change: Omit<ExecPaneLabel, 't' | 'bid'>) => host?.paneLabel(machine, key, instance, change),
      adapterFor: (machine: string, target: string, o: { cwdOf(sessionKey: string): string | undefined; paneOf?(sessionKey: string): { server?: string; managed?: boolean; label?: string; startupPolicy?: PaneStartupPolicy } | undefined; namedOf?(sessionKey: string): string | undefined }) =>
        placedAdapter(kernel, machine, target, o.cwdOf, o.paneOf, o.namedOf),
      query: (machine: string, op: ExecQueryOp, args: Record<string, unknown>, signal?: AbortSignal) => {
        if (!host) return Promise.reject(Object.assign(new Error('the executors module is not running'), { code: 'unavailable' }));
        return queryMachine(host, machine, op, args, signal);
      },
      // Feature `session.close` (session-placement §5.7): the session's binding there, closed by its executor.
      // Only "never opened there" is answered here; anything this host cannot ask is said so, never guessed.
      paneClose: (machine: string, sessionKey: string, instance: string, o: { why: 'archive' | 'close' | 'clean'; by?: string; force?: boolean }) => {
        if (!host) return Promise.reject(Object.assign(new Error('the executors module is not running'), { code: 'unavailable' }));
        const m = host.machine(machine);
        if (!m || m.state !== 'approved') return Promise.reject(Object.assign(new Error(`no approved machine ${machine}: its executor cannot be asked; nothing was closed (a tab may still be open there)`), { code: 'machine_unknown', detail: { machine } }));
        const row = host.bindingOf(sessionKey, instance);
        // No binding row (rows are never deleted): no open was ever sent there, so agents-io opened no tab for it.
        if (!row) return Promise.resolve({ state: 'not_running' });
        if (row.machine_id !== m.machine_id) return Promise.reject(Object.assign(new Error(`${sessionKey} ran on an earlier enrolment of ${machine}: its executor there cannot be asked; nothing was closed (aio panes clean --on ${machine} lists what agents-io opened there)`), { code: 'unreachable', detail: { machine } }));
        return closeOnMachine(host, machine, row.bid, o);
      },
      // Executor feature `run.apply`: a model, effort or mode chosen here, typed into the session's idle terminal now.
      applyRun: (machine: string, sessionKey: string, instance: string, run: { model?: string; effort?: string; mode?: 'default' | 'plan' }) => {
        if (!host) return Promise.reject(Object.assign(new Error('the executors module is not running'), { code: 'unavailable' }));
        const m = host.machine(machine);
        if (!m || m.state !== 'approved') return Promise.reject(Object.assign(new Error(`no approved machine ${machine}`), { code: 'machine_unknown', detail: { machine } }));
        const row = host.bindingOf(sessionKey, instance);
        if (!row || row.machine_id !== m.machine_id) return Promise.reject(Object.assign(new Error(`${sessionKey} has no binding on ${machine}`), { code: 'unreachable', detail: { machine } }));
        return applyRunOnMachine(host, machine, row.bid, run);
      },
      // Feature `session.adopt` (observe-only §15.2): adopt an observed terminal agent on demand.
      adopt: (args: SessionAdoptArgs & { by?: string }) => {
        if (!host) return Promise.resolve({ ok: false as const, code: 'unavailable', message: 'the executors module is not running' });
        return adoptObservedSession(kernel, host, args);
      },
    },
    connect: (hello: unknown): KernelOutcome | Promise<KernelOutcome> => {
      if (!host || kernel.stopping()) return { ok: false, code: 'unavailable', message: 'the executors module is not running' };
      const refused = (e: unknown): KernelOutcome => {
        if (e instanceof EnrollError) return { ok: false, code: e.code, message: e.message };
        throw e;
      };
      try {
        const op = (hello as { op?: unknown } | null)?.op;
        if (op === 'observed' || op === 'observed_warnings' || op === 'adopt' || op === 'forget') return observeCommand(kernel, host, observeArgs(hello)).then((value): KernelOutcome => ({ ok: true, value }), refused);
        if (op === 'panes.clean') {
          const c = (hello ?? {}) as Record<string, unknown>;
          return panesClean(kernel, host, { ...(typeof c.machine === 'string' && c.machine ? { machine: c.machine } : {}), dryRun: c.dryRun === true, force: c.force === true, unknown: c.unknown === true }).then((value): KernelOutcome => ({ ok: true, value }));
        }
        if (op === 'update') {
          const c = (hello ?? {}) as Record<string, unknown>;
          return updateCommand(host, typeof c.name === 'string' && c.name ? c.name : undefined, {
            all: c.all === true,
            force: c.force === true,
            retry: c.retry === true,
            wait: c.wait === true,
            ...(typeof c.timeoutMs === 'number' && Number.isFinite(c.timeoutMs) ? { timeoutMs: c.timeoutMs } : {}),
          }).then((res): KernelOutcome => ({ ok: true, value: res }));
        }
        const skills = skillsConnect(host, hello);
        if (skills) return skills;
        return { ok: true, value: command(host, hello, act) };
      } catch (e) {
        return refused(e);
      }
    },
  };
}

/**
 * The adapter of a session created on `machine` to run on its executor's instance `target`
 * (feature `session.create.place`): `@<machine>/<target>`, the same id for every session there and
 * after a restart (the native id is found again by it), each session's directory its own; a
 * session created with a pane (`paneOf`, feature `session.pane`) opens with `pane`.
 */
export function placedAdapter(
  kernel: KernelContext,
  machine: string,
  target: string,
  cwdOf: (sessionKey: string) => string | undefined,
  paneOf?: (sessionKey: string) => { server?: string; managed?: boolean; label?: string; startupPolicy?: PaneStartupPolicy } | undefined,
  namedOf?: (sessionKey: string) => string | undefined,
): RemoteHarness {
  return new RemoteHarness({
    name: placedAdapterId(machine, target),
    launch: { machine, target },
    kernel: { db: kernel.db, events: (k, from) => kernel.events(k, from) },
    log: (l, m, d) => kernel.log(l, m, d),
    placed: { cwdOf, ...(paneOf ? { paneOf } : {}), ...(namedOf ? { namedOf } : {}) },
  });
}

export { placedAdapterId };

/**
 * One question to an approved machine's executor (`q`): its answer's value, or a rejection with
 * `{ code, message, detail? }` (`machine_unknown`, `machine_away`, `unsupported` when its executor
 * does not list the op's feature, or the executor's own refusal).
 */
export async function queryMachine(host: ExecutorHost, machine: string, op: ExecQueryOp, args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const no = (code: string, message: string, detail?: Record<string, unknown>) => Object.assign(new Error(message), { code, ...(detail ? { detail } : {}) });
  const m = host.machine(machine);
  if (!m || m.state !== 'approved') throw no('machine_unknown', `no approved machine ${machine}`, { machine, ...(m ? { state: m.state } : {}) });
  const feature = EXEC_QUERY_OPS[op];
  const features = host.execInfo(m.machine_id)?.features ?? [];
  if (!features.includes(feature)) throw no('unsupported', `${machine}'s executor is older: it does not answer ${op} (feature ${feature})`);
  // `pane: true` only to an executor that opens panes (feature `pane`); an older one is said as such, never asked.
  if (args.pane === true && !features.includes(EXEC_FEATURES.pane)) throw no('pane_unsupported', `${machine}'s aio-exec cannot open panes; update it`, { reason: 'executor_too_old', machine });
  // Feature `models`: a model name only to an executor that resolves them.
  if (args.namedModel !== undefined && !features.includes(EXEC_FEATURES.models)) throw no('model_unavailable', `${machine}'s executor is too old to resolve model names; update it`, { reason: 'executor_too_old', machine });
  // A session's binding there (host-side names, never sent): its `bid`, so the answer says whether the name needs a new process for it.
  const { sessionKey, instance, ...sent } = args;
  // Never forward `allowOutside` to an older executor that does not advertise `item.diff.outside`.
  if ((op === 'session.item.diff' || op === 'session.diff.file') && !features.includes(EXEC_FEATURES.itemDiffOutside)) {
    delete sent.allowOutside;
  }
  if (typeof sessionKey === 'string' && typeof instance === 'string') {
    const row = host.bindingOf(sessionKey, instance);
    if (row && row.machine_id === m.machine_id) sent.bid = row.bid;
  }
  const r = await host.query(m.machine_id, op, sent, undefined, signal);
  if (!r.ok) throw no(r.error?.code ?? 'refused', r.error?.message ?? 'refused', r.error?.detail);
  return (r.value && typeof r.value === 'object' ? r.value : {}) as Record<string, unknown>;
}

/**
 * How long the host waits for a close's answer: above the executor's worst case (a forced Stop's
 * 15 s, `pane.closeWaitMs` at most 60 s, the quiet transcript's 10 s and SIGKILL's 2 s, its herdr
 * calls), so `pending` means the link or the executor did not answer, not a slow agent.
 */
export const PANE_CLOSE_WAIT_MS = 150_000;

/**
 * Close a binding's herdr tab on its machine (feature `session.close`, session-placement §5.7): the
 * executor command `paneClose` on that binding's command order, waited for. Refused, never queued,
 * while the machine is away (`unreachable`: a tab closing later on someone's screen would surprise
 * them) or its executor is older (`unsupported`, `executor_too_old`). No answer in time: `pending`
 * (the link broke, or the executor did not answer: the close may still finish there), and the
 * command is never sent or resent after that.
 */
export async function closeOnMachine(host: ExecutorHost, machine: string, bid: string, o: { why: 'archive' | 'close' | 'clean'; by?: string; force?: boolean; tab?: string }, ms = PANE_CLOSE_WAIT_MS): Promise<Record<string, unknown>> {
  const no = (code: string, message: string, detail?: Record<string, unknown>) => Object.assign(new Error(message), { code, ...(detail ? { detail } : {}) });
  const m = host.machine(machine);
  if (!m || m.state !== 'approved') throw no('machine_unknown', `no approved machine ${machine}`, { machine });
  if (!host.isLive(m.machine_id)) throw no('unreachable', `${machine} is away: nothing was closed (a close is never queued: run it again when ${machine} is back)`, { machine });
  if (!(host.execInfo(m.machine_id)?.features ?? []).includes(EXEC_FEATURES.paneClose)) throw no('unsupported', `${machine}'s aio-exec is older: it closes no tabs (update it there); nothing was closed`, { reason: 'executor_too_old', machine });
  const cid = execCid.paneClose(randomUUID());
  const answer = host.result(cid, ms);
  host.enqueue(bid, 'paneClose', cid, { gen: host.lastGen(bid), why: o.why, ...(o.by !== undefined ? { by: o.by } : {}), ...(o.force ? { force: true } : {}), ...(o.tab !== undefined ? { tab: o.tab } : {}) });
  host.pump();
  const r = await answer;
  if (!r) {
    host.abandonCommand(bid, cid);
    return { state: 'pending' };
  }
  if (!r.ok) throw no(r.error?.code ?? 'close_failed', r.error?.message ?? 'refused', r.error?.detail);
  return (r.value && typeof r.value === 'object' ? r.value : {}) as Record<string, unknown>;
}

/**
 * Executor feature `run.apply`: the command `applyRun` on a binding's command order, waited for. Refused,
 * never queued, while the machine is away or its executor is older (`unsupported`, `executor_too_old`).
 * No answer in time: `deferred` (the change is typed before the next message as it is without this command).
 */
export async function applyRunOnMachine(host: ExecutorHost, machine: string, bid: string, run: { model?: string; effort?: string; mode?: 'default' | 'plan' }, ms = 20_000): Promise<{ state: 'applied' | 'deferred' }> {
  const no = (code: string, message: string, detail?: Record<string, unknown>) => Object.assign(new Error(message), { code, ...(detail ? { detail } : {}) });
  const m = host.machine(machine);
  if (!m || m.state !== 'approved') throw no('machine_unknown', `no approved machine ${machine}`, { machine });
  if (!host.isLive(m.machine_id)) throw no('unreachable', `${machine} is away`, { machine });
  if (!(host.execInfo(m.machine_id)?.features ?? []).includes(EXEC_FEATURES.applyRun)) throw no('unsupported', `${machine}'s aio-exec is older: it types no change into a terminal at once (update it there)`, { reason: 'executor_too_old', machine });
  const cid = execCid.applyRun(randomUUID());
  const answer = host.result(cid, ms);
  host.enqueue(bid, 'applyRun', cid, { gen: host.lastGen(bid), run });
  host.pump();
  const r = await answer;
  if (!r) {
    host.abandonCommand(bid, cid);
    return { state: 'deferred' };
  }
  if (!r.ok) throw no(r.error?.code ?? 'input_unavailable', r.error?.message ?? 'refused', r.error?.detail);
  const state = (r.value as { state?: unknown } | undefined)?.state;
  return { state: state === 'applied' ? 'applied' : 'deferred' };
}

/** One line of `aio panes clean` (session-placement §5.7). */
export interface PanesCleanLine {
  machine: string;
  /** `herdr w1:p3` on that machine; absent for a machine that was not asked. */
  where?: string;
  label?: string;
  session?: string;
  /** The tab's state there (`ExecPaneTab.state`), `archived` with a running one's session archived. */
  state?: string;
  /** `close` (would, with --dry-run), `closed`, `kept` (`why`), `failed` (`why`). */
  action: 'close' | 'closed' | 'kept' | 'failed';
  why?: string;
  /** It ends a running agent. */
  ends?: boolean;
}

/**
 * `aio panes clean [--on <machine>] [--dry-run] [--unknown] [--force]` (session-placement §5.7):
 * every live machine's `pane.tabs` (the tabs its executor's journal says agents-io opened there),
 * joined with this host's sessions. A candidate: an exited agent's tab, an earlier start's launcher
 * (no agent: `closable`), the current agent of a session that is archived, or (`--unknown`) that
 * this host does not know: those end it, with the same refusals as `aio close` (`--force` passes
 * them: Stop, typed text discarded, SIGKILL once its transcript is quiet). Kept: a running agent of
 * a session in use, an earlier start's live agent (the executor ends none by the clean-up), one
 * whose session is unknown here (without `--unknown`), anything the executor says is not its own
 * now. One close at a time; `--dry-run` asks and closes nothing. The owner's (the local socket).
 */
export async function panesClean(kernel: KernelContext, host: ExecutorHost, o: { machine?: string; dryRun: boolean; force: boolean; unknown?: boolean }): Promise<PanesCleanLine[]> {
  const out: PanesCleanLine[] = [];
  const archived = new Map(kernel.sessions.list().map((s) => [s.sessionKey, (s as { archivedAt?: number }).archivedAt !== undefined]));
  for (const m of host.enroll.list()) {
    if (m.state !== 'approved' || (o.machine !== undefined && m.name !== o.machine)) continue;
    if (!host.isLive(m.machineId)) {
      out.push({ machine: m.name, action: 'kept', why: 'away: not asked' });
      continue;
    }
    if (!(host.execInfo(m.machineId)?.features ?? []).includes(EXEC_FEATURES.paneClose)) {
      out.push({ machine: m.name, action: 'kept', why: 'its aio-exec is older: it lists and closes no tabs (update it there)' });
      continue;
    }
    const r = await host.query(m.machineId, 'pane.tabs', {});
    if (!r.ok) {
      out.push({ machine: m.name, action: 'failed', why: r.error?.message ?? 'it did not answer' });
      continue;
    }
    const tabs = ((r.value as { tabs?: ExecPaneTab[] } | undefined)?.tabs ?? []) as ExecPaneTab[];
    for (const t of tabs) {
      const row = host.bindingByBid(t.bid);
      const key = row?.session_key;
      const where = `herdr ${t.server !== 'default' ? `${t.server} ` : ''}${t.pane}`;
      const isArchived = key !== undefined && archived.get(key) === true;
      const line: PanesCleanLine = { machine: m.name, where, ...(t.label !== undefined ? { label: t.label } : {}), ...(key !== undefined ? { session: key } : {}), state: t.state === 'running' && isArchived ? 'running, archived' : t.state, action: 'kept' };
      let ask: { tab?: string } | undefined;
      if (t.state === 'closing') line.why = 'a close is under way';
      else if (t.state === 'kept') line.why = t.why ?? 'not agents-io’s to close now';
      else if (!row) line.why = 'this host no longer has its session (aio exec panes clean on that machine)';
      else if (t.state === 'exited') ask = { tab: t.cid };
      else if (!t.current) {
        // An earlier start's: its launcher (no agent) is closed; a live agent there never by the clean-up.
        if (t.closable) ask = { tab: t.cid };
        else line.why = t.why ?? 'an agent agents-io started still runs there: aio close ends it';
      } else if (isArchived) ask = {};
      else if (key === undefined || !archived.has(key)) {
        if (o.unknown) ask = {};
        else line.why = 'its session is unknown here: --unknown closes it';
      } else line.why = 'in use';
      if (ask) {
        line.action = 'close';
        if (t.state === 'running') line.ends = true;
        if (!o.dryRun) {
          try {
            const v = await closeOnMachine(host, m.name, t.bid, { why: 'clean', by: 'aio panes clean', ...(o.force ? { force: true } : {}), ...ask });
            line.action = v.state === 'closed' || v.state === 'not_running' ? 'closed' : 'failed';
            if (line.action === 'failed') line.why = v.state === 'closing' ? 'the agent was asked to end; its tab closes when it does' : 'no answer in time (it may still close there)';
          } catch (e) {
            line.action = 'failed';
            line.why = `${(e as { code?: string }).code ?? 'refused'}: ${(e as Error).message}`;
          }
        }
      }
      out.push(line);
    }
  }
  return out;
}

/** An `aio observe` command as the socket brought it (unchecked JSON). */
function observeArgs(raw: unknown): ObserveCommand {
  const c = (raw ?? {}) as Record<string, unknown>;
  const s = (k: string) => (typeof c[k] === 'string' && c[k] !== '' ? (c[k] as string) : undefined);
  const machine = s('machine');
  switch (c.op) {
    case 'observed':
      return { op: 'observed', ...(machine ? { machine } : {}) };
    case 'observed_warnings':
      return { op: 'observed_warnings', ...(machine ? { machine } : {}) };
    case 'adopt': {
      const ref = s('ref');
      if (!ref) throw new EnrollError('invalid', 'adopt: which terminal agent (ref)');
      return { op: 'adopt', ref, ...(machine ? { machine } : {}) };
    }
    default: {
      const session = s('session');
      if (!session) throw new EnrollError('invalid', 'forget: which session');
      return { op: 'forget', session };
    }
  }
}

function command(host: ExecutorHost, raw: unknown, act: (op: 'approve' | 'reject' | 'revoke', name: string, by: string) => unknown): unknown {
  const c = (raw && typeof raw === 'object' ? raw : {}) as Partial<ExecutorCommand> & { name?: unknown };
  const name = typeof c.name === 'string' ? c.name : '';
  switch (c.op) {
    case 'invite':
      // The host's own machine has that name (its local observe child, and `placement.machine` of every session that runs here).
      if (name === LOCAL_MACHINE_NAME) throw new EnrollError('reserved', `${LOCAL_MACHINE_NAME} is this host's own machine; give the other machine another name`);
      return host.enroll.invite(name, { approved: (c as { approved?: unknown }).approved === true, by: 'owner (cli)' });
    case 'approve':
    case 'reject':
    case 'revoke':
      return act(c.op, name, 'owner (cli)');
    case 'list':
      return listMachines(host);
    default:
      throw new EnrollError('invalid', 'unknown executor command');
  }
}

/** `aio executor list`: every machine's row, whether it is connected, the kinds it drives, its default directory, and update/version status. */
export function listMachines(host: ExecutorHost): MachineListEntry[] {
  const wsUrl = host.publicUrl ? wsUrlOf(host.publicUrl) : undefined;
  return host.enroll.list().map((m) => {
    const kinds = [...new Set(host.inventoryOf(m.machineId).filter((i) => i.mode === 'drive').map((i) => i.kind))];
    const info = host.execInfo(m.machineId);
    const defaultCwd = info?.defaultCwd;
    const isLocal = m.name === LOCAL_MACHINE_NAME;
    const version = isLocal ? (host.hostReleaseVersion() ?? info?.version) : info?.version;
    const versionRelation: ExecutorVersionRelation | undefined = isLocal
      ? (version ? 'current' : undefined)
      : (version || host.hostReleaseVersion() ? host.versionRelationOf(version) : undefined);
    const live = host.isLive(m.machineId);
    const startup = live ? undefined : host.startingOf(m.machineId);
    const connectionState: 'connected' | 'starting' | 'away' = live ? 'connected' : startup ? 'starting' : 'away';
    const update = isLocal ? undefined : host.machineUpdateView(m.machineId, m.name);
    const limits = info?.limits;
    const activeHarnesses = host.activeHarnessesOf(m.machineId);
    return {
      ...m,
      live,
      connectionState,
      ...(startup ? { startup } : {}),
      ...(!isLocal && wsUrl ? { wsUrl } : {}),
      ...(kinds.length ? { kinds } : {}),
      ...(defaultCwd !== undefined ? { defaultCwd } : {}),
      ...(info?.pane ? { pane: { state: info.pane.state, default: info.pane.default } } : {}),
      ...(version !== undefined ? { version } : {}),
      ...(versionRelation !== undefined ? { versionRelation } : {}),
      ...(update ? { update } : {}),
      ...(info?.agentTools ? { agentTools: info.agentTools } : {}),
      ...(limits ? { limits: { ...limits } } : {}),
      ...(activeHarnesses !== undefined ? { activeHarnesses } : {}),
      ...(m.state === 'approved' ? { skills: machineSkillSet(host, m) } : {}),
    };
  });
}

/**
 * The approved machines as the `machines` frame lists them (feature `session.placement`): `ready`
 * while connected, else `away` with when it was last seen; the kinds and instances it drives and
 * its default directory from its last `hello`; the terminal agents of its last `observed` list,
 * metadata only (OV-8: no title, nothing of the conversation), the pane in the `ObservePane` shape.
 * A machine named `local` is the host's own (`self`): the kernel merges its agents into its own entry.
 */
export function placementMachines(host: ExecutorHost): PlacementMachine[] {
  const observed = new Map<string, ObservedView[]>();
  for (const e of host.observedLists()) {
    if (!e.live) continue;
    const entries = observed.get(e.machineId);
    if (entries) entries.push(e);
    else observed.set(e.machineId, [e]);
  }
  const wsUrl = host.publicUrl ? wsUrlOf(host.publicUrl) : undefined;
  return host.enroll
    .list()
    .filter((m) => m.state === 'approved')
    .map((m): PlacementMachine => {
      const driven = host.inventoryOf(m.machineId).filter((i) => i.mode === 'drive');
      const info = host.execInfo(m.machineId);
      const live = host.isLive(m.machineId);
      const startup = live ? undefined : host.startingOf(m.machineId);
      const connectionState: 'connected' | 'starting' | 'away' = live ? 'connected' : startup ? 'starting' : 'away';
      const isLocal = m.name === LOCAL_MACHINE_NAME;
      const version = isLocal ? (host.hostReleaseVersion() ?? info?.version) : info?.version;
      const versionRelation: ExecutorVersionRelation | undefined = isLocal
        ? (version ? 'current' : undefined)
        : (version || host.hostReleaseVersion() ? host.versionRelationOf(version) : undefined);
      const update = isLocal ? undefined : host.machineUpdateView(m.machineId, m.name);
      const observeTrusted = isLocal || host.isObserveTrusted(m.machineId);
      const limits = info?.limits;
      const activeHarnesses = host.activeHarnessesOf(m.machineId);
      const entries = observed.get(m.machineId) ?? [];
      return {
        name: m.name,
        machineId: m.machineId,
        self: isLocal,
        ...(m.hostname ? { hostname: m.hostname } : {}),
        ...(m.address ? { address: m.address } : {}),
        state: live ? 'ready' : 'away',
        connectionState,
        ...(startup ? { startup } : {}),
        ...(!live && m.lastSeen !== undefined ? { lastSeen: m.lastSeen } : {}),
        kinds: [...new Set(driven.map((i) => i.kind))],
        ...(info?.defaultCwd !== undefined ? { defaultCwd: info.defaultCwd } : {}),
        ...(info?.features ? { features: [...info.features] } : {}),
        instances: driven.map((i) => ({ target: i.name, kind: i.kind, ...(i.native ? { native: i.native } : {}), ...(i.flavor ? { flavor: i.flavor } : {}) })),
        // Feature `session.pane`: it can open an agent in a new herdr tab (as its executor said at its last hello).
        ...(info?.pane ? { pane: { mux: 'herdr', state: info.pane.state, ...(info.pane.servers ? { servers: [...info.pane.servers] } : {}), default: info.pane.default, kinds: [...info.pane.kinds] } } : {}),
        // A retained list (even an empty one) is diagnostic only until a successful scan.
        ...(host.hasCurrentObservedList(m.machineId) ? { observed: entries.map(observedEntry) } : {}),
        ...(version !== undefined ? { version } : {}),
        ...(versionRelation !== undefined ? { versionRelation } : {}),
        ...(update ? { update } : {}),
        ...(!isLocal && wsUrl ? { wsUrl } : {}),
        ...(!observeTrusted ? { observeTrusted: false, observeWarning: UNTRUSTED_OBSERVE_WARNING } : {}),
        ...(limits ? { limits: { ...limits } } : {}),
        ...(activeHarnesses !== undefined ? { activeHarnesses } : {}),
        ...(info?.agentTools ? { agentTools: info.agentTools } : {}),
        ...(info?.helloAt !== undefined ? { helloAt: info.helloAt } : {}),
      };
    });
}

/** One terminal agent of a machine's list, as `machines` gives it: only these fields, whatever else the executor sent. */
function observedEntry(e: ObservedView): PlacementObserved {
  const w = e.where;
  const v = adoptabilityOf(e);
  // A partial scan can retain one pane while other terminals are current. Keep the gap
  // visible so a miss cannot prove exit. Only `aio observe` gets the old coordinates.
  if (!v.ok && (v.reason === 'stale' || v.reason === 'identity_conflict')) {
    return {
      ref: e.ref, kind: e.kind, startedAt: e.startedAt, where: { mux: w.mux },
      bound: false, state: 'unknown', input: 'none',
      chat: { status: v.status, reason: v.reason, message: v.displayMessage },
    };
  }
  const pane = w.mux !== 'none' && w.pane ? { mux: w.mux, ...(w.server ? { server: w.server } : {}), id: w.pane } : undefined;
  const modelId = (e as { modelId?: unknown }).modelId;
  const tab =
    w.mux === 'herdr' && typeof w.tabId === 'string' && w.tabId
      ? {
          mux: 'herdr' as const,
          server: w.server ?? 'default',
          id: w.tabId,
          ...(w.pane !== undefined ? { pane: w.pane } : {}),
          ...(typeof w.workspaceId === 'string' && w.workspaceId ? { workspaceId: w.workspaceId } : {}),
          ...(typeof w.workspaceLabel === 'string' && w.workspaceLabel ? { workspaceLabel: w.workspaceLabel } : {}),
          ...(typeof w.tabLabel === 'string' && w.tabLabel ? { label: w.tabLabel } : {}),
        }
      : undefined;
  // The session it is listed under: the one that adopted it, else the session whose conversation it holds (one agents-io
  // started in a tab, or resumed by hand), so every terminal UI joins its session the same way (decision 68).
  const session = e.session ?? (!v.ok && v.code === 'native_in_use' ? e.drivenSession : undefined);
  const harnessKind =
    canonicalHarnessKind(e.harnessKind, HARNESS_KIND_ALIASES) ??
    canonicalHarnessKind(e.kind, HARNESS_KIND_ALIASES);
  const resolvedId = v.ok || session !== undefined
    ? (authoritativeConversationId(e.conversationId, e.machineId) ?? authoritativeConversationId(e.nativeId, e.machineId))
    : undefined;
  return {
    ref: e.ref,
    kind: e.kind,
    ...(harnessKind !== undefined ? { harnessKind } : {}),
    ...(e.cwd !== undefined ? { cwd: e.cwd } : {}),
    startedAt: e.startedAt,
    where: {
      mux: w.mux,
      ...(w.server !== undefined ? { server: w.server } : {}),
      ...(w.pane !== undefined ? { pane: w.pane } : {}),
      ...(w.terminal !== undefined ? { terminal: w.terminal } : {}),
      ...(typeof w.workspaceId === 'string' && w.workspaceId ? { workspaceId: w.workspaceId } : {}),
      ...(typeof w.workspaceLabel === 'string' && w.workspaceLabel ? { workspaceLabel: w.workspaceLabel } : {}),
      ...(typeof w.tabId === 'string' && w.tabId ? { tabId: w.tabId } : {}),
      ...(typeof w.tabLabel === 'string' && w.tabLabel ? { tabLabel: w.tabLabel } : {}),
    },
    ...(pane ? { pane } : {}),
    ...(tab ? { tab } : {}),
    // Decision 68: a terminal UI in a multiplexer pane is `pane`, whoever started it.
    hosting: pane ? 'pane' : 'terminal',
    // A terminal agents-io started (or one holding its session's conversation) is that session's, as an adopted one is.
    chat: session !== undefined ? { status: 'adopted' } : chatAvailabilityOf(e),
    ...(resolvedId !== undefined ? { nativeId: resolvedId, conversationId: resolvedId } : {}),
    ...(typeof modelId === 'string' && modelId ? { modelId } : {}),
    state: e.state,
    input: e.input,
    bound: v.ok || session !== undefined,
    ...(session !== undefined ? { sessionKey: session } : {}),
    ...(v.ok || session !== undefined ? (e.note !== undefined ? { note: e.note } : {}) : { note: v.displayMessage }),
    ...(typeof (e as { version?: unknown }).version === 'string' ? { version: (e as { version: string }).version } : {}),
    ...(typeof (e as { client?: unknown }).client === 'string' ? { client: (e as { client: string }).client } : {}),
    ...observedChildrenMeta(e),
  };
}

const VALID_CHILD_STATES = new Set<ExecObservedChild['state']>(['running', 'completed', 'failed', 'ended']);

/** Sanitize OV-8 subagent child metadata on an observed parent entry (never forwarding prompts/content). */
function observedChildrenMeta(e: ObservedView): Pick<PlacementObserved, 'runningChildren' | 'children'> {
  const rawChildren = Array.isArray(e.children) ? e.children : undefined;
  const children: ExecObservedChild[] | undefined = rawChildren
    ? rawChildren
        .filter((c): c is ExecObservedChild => {
          if (!c || typeof c !== 'object') return false;
          const r = c as Record<string, unknown>;
          return (
            typeof r.id === 'string' &&
            r.id.length > 0 &&
            r.id.length <= 256 &&
            r.kind === 'subagent' &&
            typeof r.parent === 'string' &&
            r.parent.length > 0 &&
            r.parent.length <= 256 &&
            typeof r.state === 'string' &&
            VALID_CHILD_STATES.has(r.state as ExecObservedChild['state'])
          );
        })
        .slice(0, 64)
        .map((c) => ({
          id: c.id,
          kind: 'subagent' as const,
          parent: c.parent,
          state: c.state,
          ...(typeof c.role === 'string' && c.role.trim() ? { role: c.role.trim().slice(0, 128) } : {}),
          ...(typeof c.startedAt === 'number' && Number.isFinite(c.startedAt) && c.startedAt >= 0 ? { startedAt: Math.floor(c.startedAt) } : {}),
        }))
    : undefined;
  const rc =
    typeof e.runningChildren === 'number' && Number.isInteger(e.runningChildren) && e.runningChildren >= 0
      ? e.runningChildren
      : children !== undefined
        ? children.filter((c) => c.state === 'running').length
        : undefined;
  return {
    ...(rc !== undefined ? { runningChildren: rc } : {}),
    ...(children !== undefined && children.length > 0 ? { children } : {}),
  };
}

// ---- aio executor update orchestration -------------------------------------------------

const DEFAULT_EXECUTOR_UPDATE_WAIT_MS = 180_000;

function parseDurationMs(raw: string): number {
  const trimmed = raw.trim();
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/i.exec(trimmed);
  if (!m) throw new Error(`invalid duration ${JSON.stringify(raw)}`);
  const num = Number(m[1]);
  const unit = (m[2] ?? 'ms').toLowerCase();
  const mult = unit === 'ms' ? 1 : unit === 's' ? 1_000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
  const ms = Math.round(num * mult);
  if (!Number.isFinite(ms) || ms < 1) throw new Error(`duration out of range: ${JSON.stringify(raw)}`);
  return ms;
}

function updateExitCodeFor(code: string | undefined): number {
  switch (code) {
    case 'no_bundle':
    case 'usage':
      return 2;
    case 'pinned':
    case 'unsupported':
    case 'unmanaged':
    case 'quarantined':
    case 'managed_by_host':
    case 'downgrade_refused':
      return 65;
    case 'unreachable':
      return 69;
    case 'busy':
    case 'machine_away':
      return 75;
    case 'timeout':
      return 124;
    default:
      return 1;
  }
}

async function waitForMachineUpdate(
  host: ExecutorHost,
  machineId: string,
  targetVersion: string,
  fromVersion: string | undefined,
  startSeq: number,
  timeoutMs: number,
): Promise<{ status: 'updated' | 'failed' | 'rolled_back' | 'unmanaged' | 'timeout'; report?: PlacementMachineUpdate; version?: string }> {
  const sameTargetVersion = Boolean(fromVersion && parseSemver(fromVersion) && compareSemver(fromVersion, targetVersion) === 0);
  const initialMachine = host.enroll.machineById(machineId);
  const initialReportUpdatedAt = initialMachine
    ? (host.machineUpdateView(machineId, initialMachine.name).updatedAt ?? 0)
    : 0;
  return new Promise((resolve) => {
    let settled = false;
    let sawFreshTransition = false;
    let lastSeq = startSeq;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (out: { status: 'updated' | 'failed' | 'rolled_back' | 'unmanaged' | 'timeout'; report?: PlacementMachineUpdate; version?: string }) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      unsub();
      resolve(out);
    };

    const resetTimer = () => {
      if (settled) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        finish({ status: 'timeout' });
      }, timeoutMs);
      timer.unref?.();
    };

    const evaluate = () => {
      if (settled) return;
      const m = host.enroll.machineById(machineId);
      if (!m) return;
      const seq = host.updateSeqOf(machineId);
      if (seq <= lastSeq) return;
      lastSeq = seq;
      resetTimer();
      const info = host.execInfo(machineId);
      const view = host.machineUpdateView(machineId, m.name);
      const reportUpdated = (view.updatedAt ?? 0) > initialReportUpdatedAt;
      const isStarting = host.startingOf(machineId) !== undefined;
      if (view.state === 'staging' || view.state === 'switching' || view.state === 'probation') {
        sawFreshTransition = true;
      }
      if (view.state === 'unmanaged') {
        finish({ status: 'unmanaged', report: view, ...(info?.version ? { version: info.version } : {}) });
        return;
      }
      if (view.state === 'failed') {
        if (!sawFreshTransition && isStarting && !reportUpdated) return;
        finish({ status: 'failed', report: view, ...(info?.version ? { version: info.version } : {}) });
        return;
      }
      if (view.state === 'rolled_back') {
        if (!sawFreshTransition && isStarting && !reportUpdated) return;
        finish({ status: 'rolled_back', report: view, ...(info?.version ? { version: info.version } : {}) });
        return;
      }
      if (view.state === 'idle' && info?.version && compareSemver(info.version, targetVersion) === 0) {
        if (sameTargetVersion && !sawFreshTransition) return;
        finish({ status: 'updated', report: view, version: info.version });
        return;
      }
      if (sawFreshTransition && view.state === 'idle' && info?.version && compareSemver(info.version, targetVersion) !== 0) {
        finish({ status: 'rolled_back', report: view, version: info.version });
        return;
      }
    };

    resetTimer();
    const unsub = host.onUpdateChange(evaluate);

    evaluate();
  });
}

async function triggerSingleUpdate(
  host: ExecutorHost,
  name: string,
  opts: { force?: boolean; retry?: boolean; wait?: boolean; timeoutMs?: number },
): Promise<{ ok: boolean; exitCode: number; code?: string; message?: string; item: UpdateMachineOutcome }> {
  if (name === LOCAL_MACHINE_NAME) {
    const msg = `${LOCAL_MACHINE_NAME} is managed by the host (use 'aio host update')`;
    return { ok: false, exitCode: 65, code: 'managed_by_host', message: msg, item: { machine: name, action: 'skipped', code: 'managed_by_host', reason: msg } };
  }
  const m = host.machine(name);
  if (!m || m.state !== 'approved') {
    const msg = `no approved machine ${name}`;
    return { ok: false, exitCode: 1, code: 'unknown_machine', message: msg, item: { machine: name, action: 'failed', code: 'unknown_machine', reason: msg } };
  }
  const release = host.releaseOfferFor(m.name);
  if (!release) {
    const msg = 'no portable executor bundle available on this host';
    return { ok: false, exitCode: 2, code: 'no_bundle', message: msg, item: { machine: name, action: 'failed', code: 'no_bundle', reason: msg } };
  }
  const fromVersion = host.execInfo(m.machine_id)?.version;
  if (!host.isLive(m.machine_id)) {
    const msg = `${name} is away (offline)`;
    return { ok: false, exitCode: 75, code: 'machine_away', message: msg, item: { machine: name, action: 'failed', code: 'machine_away', reason: msg, ...(fromVersion ? { fromVersion } : {}), toVersion: release.version } };
  }
  const features = host.execInfo(m.machine_id)?.features ?? [];
  if (!features.includes(EXEC_FEATURES.update)) {
    const msg = `${name}'s executor is older and does not support remote updates`;
    return { ok: false, exitCode: 65, code: 'unsupported', message: msg, item: { machine: name, action: 'failed', code: 'unsupported', reason: msg, ...(fromVersion ? { fromVersion } : {}), toVersion: release.version } };
  }
  const view = host.machineUpdateView(m.machine_id, m.name);
  if (!view.managed || view.state === 'unmanaged') {
    const msg = `${name} is running unmanaged (start this executor with 'aio exec keep')`;
    return { ok: false, exitCode: 65, code: 'unmanaged', message: msg, item: { machine: name, action: 'failed', code: 'unmanaged', reason: msg, ...(fromVersion ? { fromVersion } : {}), toVersion: release.version } };
  }
  if (view.state === 'staging' || view.state === 'switching' || view.state === 'probation') {
    const msg = `update already in progress on ${name} (${view.state})`;
    return { ok: false, exitCode: 75, code: 'busy', message: msg, item: { machine: name, action: 'failed', code: 'busy', reason: msg, ...(fromVersion ? { fromVersion } : {}), toVersion: release.version } };
  }
  if (view.quarantinedVersion === release.version && !opts.retry) {
    const msg = `${name} quarantined v${release.version} after an earlier failure (pass --retry to override)`;
    return { ok: false, exitCode: 65, code: 'quarantined', message: msg, item: { machine: name, action: 'failed', code: 'quarantined', reason: msg, ...(fromVersion ? { fromVersion } : {}), toVersion: release.version, quarantinedVersion: view.quarantinedVersion } };
  }
  if (view.policy === 'pinned' && !opts.force) {
    const msg = `${name} is pinned by policy (pass --force to override)`;
    return { ok: false, exitCode: 65, code: 'pinned', message: msg, item: { machine: name, action: 'skipped', code: 'pinned', reason: msg, ...(fromVersion ? { fromVersion } : {}), toVersion: release.version } };
  }
  const rel = host.versionRelationOf(fromVersion);
  if (rel === 'current' && !opts.force) {
    return {
      ok: true,
      exitCode: 0,
      item: { machine: name, action: 'skipped', reason: 'current', ...(fromVersion ? { fromVersion } : {}), toVersion: release.version },
    };
  }
  if (rel === 'ahead' && !opts.force) {
    const msg = `${name} is running newer v${fromVersion} than host v${release.version} (pass --force to downgrade)`;
    return {
      ok: false,
      exitCode: 65,
      code: 'downgrade_refused',
      message: msg,
      item: { machine: name, action: 'skipped', code: 'downgrade_refused', reason: msg, ...(fromVersion ? { fromVersion } : {}), toVersion: release.version },
    };
  }

  const startSeq = host.updateSeqOf(m.machine_id);
  const sent = host.sendUpdateApply(m.machine_id, {
    t: 'update.apply',
    id: `upd_${randomUUID()}`,
    release,
    ...(opts.retry ? { retry: true } : {}),
    ...(opts.force ? { force: true } : {}),
  });
  if (!sent) {
    const msg = `${name} disconnected before update could start`;
    return { ok: false, exitCode: 75, code: 'machine_away', message: msg, item: { machine: name, action: 'failed', code: 'machine_away', reason: msg, ...(fromVersion ? { fromVersion } : {}), toVersion: release.version } };
  }

  if (!opts.wait) {
    return {
      ok: true,
      exitCode: 0,
      item: { machine: name, action: 'started', ...(fromVersion ? { fromVersion } : {}), toVersion: release.version },
    };
  }

  const res = await waitForMachineUpdate(host, m.machine_id, release.version, fromVersion, startSeq, opts.timeoutMs ?? DEFAULT_EXECUTOR_UPDATE_WAIT_MS);
  if (res.status === 'updated') {
    return {
      ok: true,
      exitCode: 0,
      item: { machine: name, action: 'updated', ...(fromVersion ? { fromVersion } : {}), toVersion: release.version },
    };
  }
  if (res.status === 'timeout') {
    const msg = `timed out waiting for ${name} to update to v${release.version}`;
    return {
      ok: false,
      exitCode: 124,
      code: 'timeout',
      message: msg,
      item: { machine: name, action: 'timeout', code: 'timeout', reason: msg, ...(fromVersion ? { fromVersion } : {}), toVersion: release.version },
    };
  }
  if (res.status === 'unmanaged') {
    const msg = `${name} is running unmanaged (start this executor with 'aio exec keep')`;
    return {
      ok: false,
      exitCode: 65,
      code: 'unmanaged',
      message: msg,
      item: { machine: name, action: 'failed', code: 'unmanaged', reason: msg, ...(fromVersion ? { fromVersion } : {}), toVersion: release.version },
    };
  }
  const errMsg = res.report?.error ?? (res.status === 'rolled_back' ? `rolled back from v${release.version}` : `update to v${release.version} failed`);
  return {
    ok: false,
    exitCode: 1,
    code: res.status,
    message: errMsg,
    item: {
      machine: name,
      action: res.status,
      code: res.status,
      reason: errMsg,
      ...(fromVersion ? { fromVersion } : {}),
      toVersion: release.version,
      ...(res.report?.quarantinedVersion ? { quarantinedVersion: res.report.quarantinedVersion } : {}),
    },
  };
}

export async function updateCommand(
  host: ExecutorHost,
  name: string | undefined,
  opts: { all?: boolean; force?: boolean; retry?: boolean; wait?: boolean; timeoutMs?: number },
): Promise<{ ok: boolean; exitCode: number; code?: string; message?: string; items?: UpdateMachineOutcome[]; item?: UpdateMachineOutcome }> {
  if (!opts.all) {
    if (!name) return { ok: false, exitCode: 2, code: 'usage', message: 'machine name or --all is required' };
    const r = await triggerSingleUpdate(host, name, opts);
    return {
      ok: r.ok,
      exitCode: r.exitCode,
      ...(r.code ? { code: r.code } : {}),
      ...(r.message ? { message: r.message } : {}),
      item: r.item,
    };
  }

  const release = host.resolveBundle();
  if (!release) {
    return { ok: false, exitCode: 2, code: 'no_bundle', message: 'no portable executor bundle available on this host' };
  }

  const machines = host.enroll.list().filter((m) => m.state === 'approved');
  const items: UpdateMachineOutcome[] = [];
  const tasks: Array<Promise<{ index: number; res: Awaited<ReturnType<typeof triggerSingleUpdate>> }>> = [];

  for (const m of machines) {
    if (m.name === LOCAL_MACHINE_NAME) {
      items.push({ machine: m.name, action: 'skipped', reason: 'managed_by_host' });
      continue;
    }
    const fromVersion = host.execInfo(m.machineId)?.version;
    if (!host.isLive(m.machineId)) {
      items.push({ machine: m.name, action: 'skipped', reason: 'away', ...(fromVersion ? { fromVersion } : {}) });
      continue;
    }
    const features = host.execInfo(m.machineId)?.features ?? [];
    if (!features.includes(EXEC_FEATURES.update)) {
      items.push({ machine: m.name, action: 'skipped', reason: 'unsupported', ...(fromVersion ? { fromVersion } : {}) });
      continue;
    }
    const view = host.machineUpdateView(m.machineId, m.name);
    if (view.policy === 'pinned') {
      items.push({ machine: m.name, action: 'skipped', reason: 'pinned', ...(fromVersion ? { fromVersion } : {}) });
      continue;
    }
    if (!view.managed || view.state === 'unmanaged') {
      items.push({ machine: m.name, action: 'skipped', reason: 'unmanaged', ...(fromVersion ? { fromVersion } : {}) });
      continue;
    }
    const rel = host.versionRelationOf(fromVersion);
    if ((rel === 'current' || rel === 'ahead') && !opts.force) {
      items.push({ machine: m.name, action: 'skipped', reason: rel, ...(fromVersion ? { fromVersion } : {}) });
      continue;
    }
    if (view.quarantinedVersion === release.version && !opts.retry) {
      items.push({
        machine: m.name,
        action: 'skipped',
        reason: 'quarantined',
        ...(fromVersion ? { fromVersion } : {}),
        quarantinedVersion: view.quarantinedVersion,
      });
      continue;
    }
    const index = items.length;
    items.push({ machine: m.name, action: 'started', ...(fromVersion ? { fromVersion } : {}), toVersion: release.version });
    tasks.push(triggerSingleUpdate(host, m.name, opts).then((res) => ({ index, res })));
  }

  const settled = await Promise.all(tasks);
  let hasFailure = false;
  let hasTimeout = false;
  for (const { index, res } of settled) {
    items[index] = res.item;
    if (res.item.action === 'failed' || res.item.action === 'rolled_back') hasFailure = true;
    else if (res.item.action === 'timeout') hasTimeout = true;
  }

  const exitCode = hasFailure ? 1 : hasTimeout ? 124 : 0;
  return {
    ok: exitCode === 0,
    exitCode,
    ...(hasFailure ? { code: 'update_failed', message: 'one or more executor updates failed or rolled back' } : hasTimeout ? { code: 'timeout', message: 'one or more executor updates timed out' } : {}),
    items,
  };
}

// ---- aio executor -----------------------------------------------------------------------

/** `aio executor …`: one command to the running daemon, its answer printed. 0 done, 1 refused, 2 usage, 65 policy/state refused, 69 no daemon, 75 busy, 124 timeout. */
async function executorCli(a: ModuleCliArgs): Promise<number> {
  const [op, name, ...more] = a.positionals;
  const usage = () => {
    process.stderr.write('usage: aio executor invite <machine> [--approved] | approve <machine> | reject <machine> | revoke <machine> | list [--json] | update <machine>|--all [--force] [--retry] [--wait] [--timeout <dur>] [--json]\n');
    return 2;
  };
  if (more.length) return usage();
  if (op === 'update') {
    const all = a.options.all === true;
    if ((all && name !== undefined) || (!all && !name)) return usage();
    let timeoutMs: number | undefined;
    if (typeof a.options.timeout === 'string') {
      try {
        timeoutMs = parseDurationMs(a.options.timeout);
      } catch (e) {
        process.stderr.write(`aio executor update: ${(e as Error).message}\n`);
        return 2;
      }
    }
    let socket: string;
    try {
      socket = a.socket();
    } catch (e) {
      process.stderr.write(`aio executor: ${(e as Error).message}\n`);
      return 2;
    }
    const cmd: ExecutorCommand = {
      op: 'update',
      ...(name ? { name } : {}),
      ...(all ? { all: true } : {}),
      ...(a.options.force === true ? { force: true } : {}),
      ...(a.options.retry === true ? { retry: true } : {}),
      ...(a.options.wait === true ? { wait: true } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
    const r = await ask(socket, cmd);
    if (!r.ok) {
      const msg = r.code === 'unsupported' ? 'this daemon does not run executors (the executors section of its config)' : r.message;
      if (a.options.json === true) {
        process.stdout.write(`${JSON.stringify({ ok: false, code: r.code, error: msg }, null, 2)}\n`);
      } else {
        process.stderr.write(`aio executor: ${msg}\n`);
      }
      return r.code === 'unreachable' ? 69 : r.code === 'unsupported' ? 2 : updateExitCodeFor(r.code);
    }
    const res = r.value as { ok: boolean; exitCode: number; code?: string; message?: string; items?: UpdateMachineOutcome[]; item?: UpdateMachineOutcome };
    if (a.options.json === true) {
      const payload = all
        ? (res.items ?? [])
        : res.ok
          ? (res.item ?? res)
          : {
              ok: false,
              code: res.code ?? res.item?.code ?? 'update_failed',
              error: res.message ?? res.item?.reason ?? 'executor update failed',
              ...(res.item ? { item: res.item } : {}),
            };
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else if (res.items) {
      if (!res.items.length) {
        process.stdout.write('no approved executor machines\n');
      } else {
        process.stdout.write(res.items.map(renderUpdateOutcome).join('\n') + '\n');
      }
    } else if (res.item) {
      if (res.ok) process.stdout.write(`${renderUpdateOutcome(res.item)}\n`);
      else process.stderr.write(`aio executor update: ${res.message ?? res.item.reason ?? 'failed'}\n`);
    } else if (!res.ok) {
      process.stderr.write(`aio executor update: ${res.message ?? 'failed'}\n`);
    }
    return res.exitCode;
  }

  let cmd: ExecutorCommand;
  if (op === 'list' && name === undefined) cmd = { op: 'list' };
  else if ((op === 'invite' || op === 'approve' || op === 'reject' || op === 'revoke') && name) cmd = op === 'invite' ? { op, name, ...(a.options.approved === true ? { approved: true } : {}) } : { op, name };
  else return usage();
  let socket: string;
  try {
    socket = a.socket();
  } catch (e) {
    process.stderr.write(`aio executor: ${(e as Error).message}\n`);
    return 2;
  }
  // `--json`: the `machines` frame's answer as it is (feature `session.placement`): `local` first, then the executors' machines.
  const r = cmd.op === 'list' && a.options.json === true ? await askMachines(socket) : await ask(socket, cmd);
  if (!r.ok) {
    process.stderr.write(`aio executor: ${r.code === 'unsupported' ? 'this daemon does not run executors (the executors section of its config)' : r.code === 'invalid_frame' ? 'this daemon is older: it has no machines frame (list --json needs session.placement)' : r.message}\n`);
    return r.code === 'unreachable' ? 69 : r.code === 'unsupported' ? 2 : 1;
  }
  process.stdout.write(cmd.op === 'list' && a.options.json === true ? `${JSON.stringify(r.value, null, 2)}\n` : render(cmd, r.value));
  return 0;
}

function renderUpdateOutcome(o: UpdateMachineOutcome): string {
  const ver = o.fromVersion && o.toVersion ? ` (v${o.fromVersion} -> v${o.toVersion})` : o.toVersion ? ` (v${o.toVersion})` : '';
  const why = o.reason ? `: ${o.reason}` : '';
  return `${o.machine}\t${o.action}${ver}${why}`;
}

/** `aio panes clean [--on <machine>] [--dry-run] [--unknown] [--force] [--json]` (session-placement §5.7). Exit 0; 1 a close failed; 69 no daemon; 2 usage. */
async function panesCli(a: ModuleCliArgs): Promise<number> {
  const [op, ...more] = a.positionals;
  if (op !== 'clean' || more.length) {
    process.stderr.write('usage: aio panes clean [--on <machine>] [--dry-run] [--unknown] [--force] [--json]\n');
    return 2;
  }
  let socket: string;
  try {
    socket = a.socket();
  } catch (e) {
    process.stderr.write(`aio panes: ${(e as Error).message}\n`);
    return 2;
  }
  const on = typeof a.options.on === 'string' ? a.options.on : undefined;
  const r = await ask(socket, { op: 'panes.clean', ...(on !== undefined ? { machine: on } : {}), dryRun: a.options['dry-run'] === true, force: a.options.force === true, unknown: a.options.unknown === true });
  if (!r.ok) {
    process.stderr.write(`aio panes: ${r.code === 'unsupported' ? 'this daemon does not run executors (the executors section of its config)' : r.message}\n`);
    return r.code === 'unreachable' ? 69 : r.code === 'unsupported' ? 2 : 1;
  }
  const lines = r.value as PanesCleanLine[];
  if (a.options.json === true) {
    process.stdout.write(`${JSON.stringify(lines, null, 2)}\n`);
    return lines.some((l) => l.action === 'failed') ? 1 : 0;
  }
  if (!lines.length) process.stdout.write('no herdr tabs agents-io opened are left\n');
  for (const l of lines) {
    const what = l.action === 'close' ? (l.ends ? 'close (ends the agent)' : 'close') : l.action === 'kept' ? `kept: ${l.why ?? ''}` : l.action === 'failed' ? `failed: ${l.why ?? ''}` : 'closed';
    process.stdout.write(`${[l.machine, l.where ?? '-', l.label !== undefined ? JSON.stringify(l.label) : '-', l.session ?? '-', l.state ?? '-', what].join('  ')}\n`);
  }
  return lines.some((l) => l.action === 'failed') ? 1 : 0;
}

function formatStartingState(startup: StartupProgress): string {
  const parts: string[] = [];
  const fmt = (b: number) => (b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${(b / 1024).toFixed(1)} KiB` : `${(b / (1024 * 1024)).toFixed(1)} MiB`);
  if (startup.bytesDone !== undefined && startup.bytesTotal !== undefined) {
    parts.push(`${fmt(startup.bytesDone)} / ${fmt(startup.bytesTotal)}`);
  } else if (startup.bytesDone !== undefined) {
    parts.push(fmt(startup.bytesDone));
  }
  if (startup.records !== undefined) parts.push(`${startup.records} records`);
  if (startup.segmentsDone !== undefined && startup.segmentsTotal !== undefined) {
    parts.push(`${startup.segmentsDone}/${startup.segmentsTotal} segments`);
  }
  if (startup.message) parts.push(startup.message);
  return parts.length > 0 ? `starting (${startup.stage}, ${parts.join(', ')})` : `starting (${startup.stage})`;
}

function render(cmd: ExecutorCommand, v: unknown): string {
  switch (cmd.op) {
    case 'invite': {
      const x = v as { link: string; expiresAt: number; rejoin: boolean };
      const how = cmd.approved ? 'it is approved already: the first machine to join gets it' : `then approve it: aio executor approve ${cmd.name}`;
      return `${x.link}\n\nOn ${cmd.name}: aio exec join '${x.link}'\n${how}. The link is valid until ${new Date(x.expiresAt).toISOString()}${x.rejoin ? `; ${cmd.name} keeps its sessions` : ''}.\n`;
    }
    case 'approve': {
      const x = v as { hostname?: string; address?: string; local?: 'started' | 'not_started' | 'off' };
      // This machine's own executor (`executors.local`), let in again after a revoke.
      if (x.local === 'started') return `approved ${cmd.name} (this machine): its executor runs again\n`;
      if (x.local === 'not_started') return `approved ${cmd.name} (this machine); its executor did not start (the daemon's log says why)\n`;
      if (x.local === 'off') return `approved ${cmd.name} (this machine): its executor starts with executors.local in the config\n`;
      return `approved ${cmd.name}${x.hostname ? ` (${x.hostname}${x.address ? `, ${x.address}` : ''})` : ''}\n`;
    }
    case 'reject':
      return `rejected the join waiting as ${cmd.name}; the same link works for the right machine\n`;
    case 'revoke':
      return `revoked ${cmd.name}: its link is closed and its token refused; to bring it back: aio executor ${cmd.name === LOCAL_MACHINE_NAME ? 'approve' : 'invite'} ${cmd.name}\n`;
    case 'list': {
      const rows = v as MachineListEntry[];
      if (!rows.length) return 'no machines: aio executor invite <name>\n';
      return rows
        .map((m) => {
          const state =
            m.state === 'approved'
              ? m.live
                ? 'connected'
                : m.startup
                  ? formatStartingState(m.startup)
                  : 'away'
              : m.state;
          const where = [m.hostname, m.address].filter(Boolean).join(', ');
          // What it drives and where (its last hello): `claude-code,codex in ~`.
          const drives = m.kinds?.length ? `\t${m.kinds.join(',')}${m.defaultCwd !== undefined ? ` in ${m.defaultCwd}` : ''}` : '';
          // A join waits (a new machine, or a re-join of an approved one): say how to let it in.
          const waits = m.pendingSince !== undefined ? `\t(join waiting: aio executor approve ${m.name})` : '';
          // Feature `session.pane`: `pane: herdr ready (default headless)` with actionable fix hint when unavailable.
          const paneFix =
            m.pane?.state === 'no_workspace'
              ? '; fix: herdr workspace create'
              : m.pane?.state === 'not_running'
                ? '; fix: herdr'
                : '';
          const pane = m.pane ? `\tpane: herdr ${m.pane.state.replaceAll('_', ' ')} (default ${m.pane.default}${paneFix})` : '';
          // Executor update status: `v0.1.0 (behind, offered)` or `v0.2.0 (current, automatic)`.
          let ver = '';
          if (m.version) {
            const rel = m.versionRelation ?? 'unknown';
            let status = '';
            if (m.update) {
              if ((m.update.state === 'switching' || m.update.state === 'staging' || m.update.state === 'probation') && m.update.targetVersion) {
                status = `${m.update.state} -> v${m.update.targetVersion}`;
              } else if (m.update.state === 'rolled_back' && m.update.quarantinedVersion) {
                status = `rolled_back, quarantined v${m.update.quarantinedVersion}`;
              } else if (m.update.state === 'failed' || m.update.state === 'unmanaged' || m.update.state === 'unsupported') {
                status = m.update.state;
              } else if (m.update.state === 'offered' && m.update.policy !== 'offered') {
                status = `${m.update.policy}, offered`;
              } else {
                status = m.update.policy;
              }
            }
            ver = `\tv${m.version} (${rel}${status ? `, ${status}` : ''})`;
          }
          const cap =
            m.activeHarnesses !== undefined && m.limits?.maxConcurrentHarnesses !== undefined
              ? `\tharnesses ${m.activeHarnesses}/${m.limits.maxConcurrentHarnesses}`
              : m.activeHarnesses !== undefined
                ? `\tharnesses ${m.activeHarnesses}`
                : m.limits?.maxConcurrentHarnesses !== undefined
                  ? `\tmax ${m.limits.maxConcurrentHarnesses} harnesses`
                  : '';
          const endpoint = m.wsUrl ? `\t${m.wsUrl}` : '';
          // What its executor keeps for the agents there: `aio skill: 3 in place, 1 refused (<path>: unsafe, <why>); aio: unchanged (symlink)`.
          const tools = m.agentTools ? `\t${formatAgentTools(m.agentTools)}` : '';
          const skillSet = m.skills ? formatMachineSkillSet(m.skills) : '';
          return `${m.name}\t${state}${where ? `\t${where}` : ''}${drives}${pane}${cap}${ver}${endpoint}${tools}${skillSet ? `\t${skillSet}` : ''}${waits}`;
        })
        .join('\n')
        .concat('\n');
    }
    case 'update':
      return '';
    case 'panes.clean':
      return `${JSON.stringify(v)}\n`;
  }
}

/**
 * The approve card (§4.1 step 3): one per waiting join, on the owner's own chat, sent through the
 * outbox once (`executors:pending:<machineId>:<joinedAt>`) and settled in the owner's session (or a
 * log of its own, `executors`); its buttons name the join they show, so a click on an old card
 * never approves a newer join. Edited to the answer when it comes (from any path), while this
 * process knows the card. No owner chat known yet: no card (the CLI and the console remain).
 */
class ApproveCards {
  private readonly shown = new Map<string, { route: ReplyRoute; providerMessageId: string; text: string }>();

  constructor(
    private readonly kernel: KernelContext,
    private readonly host: () => ExecutorHost | undefined,
  ) {}

  private key(j: Pick<WaitingJoin, 'machineId' | 'joinedAt'>): string {
    return `${j.machineId}:${j.joinedAt}`;
  }

  private text(j: WaitingJoin): string {
    const where = [j.hostname, j.address].filter(Boolean).join(', ');
    return j.rejoin
      ? `Machine ${j.name} wants to join again${where ? ` from ${where}` : ''}. Approving it hands it ${j.name}'s sessions.`
      : `A machine wants to join as ${j.name}${where ? `: ${where}` : ''}. Approve it to let this host run agents there.`;
  }

  async send(j: WaitingJoin): Promise<void> {
    let to: ReplyRoute | null = null;
    try {
      to = this.kernel.ownerRoute();
    } catch {
      to = null;
    }
    if (!to) {
      this.kernel.log('info', `executors: ${j.name} waits for approval (aio executor approve ${j.name}); no card: the owner's chat is not known yet`);
      return;
    }
    const text = this.text(j);
    const msg: RenderedMessage = {
      text,
      actions: [
        { id: `${EXECUTORS_ACTION_PREFIX}approve:${j.machineId}:${j.joinedAt}`, label: 'Approve', style: 'primary' },
        { id: `${EXECUTORS_ACTION_PREFIX}reject:${j.machineId}:${j.joinedAt}`, label: 'Reject', style: 'danger' },
      ],
    };
    try {
      const r = await this.kernel.send(to, msg, { operationId: `executors:pending:${this.key(j)}`, sessionKey: this.kernel.owner().sessionKey ?? 'executors' });
      if (r?.status === 'delivered' && r.providerMessageId) this.shown.set(this.key(j), { route: to, providerMessageId: r.providerMessageId, text });
    } catch (e) {
      this.kernel.log('warn', `executors: the approve card for ${j.name} was not sent: ${(e as Error).message}`);
    }
  }

  /** A click on a card's button: only an owner's, only for the join the card showed. */
  async click(a: { actionId: string; origin: Origin }, act: (op: 'approve' | 'reject', name: string, by: string) => unknown): Promise<ModuleActionResult | undefined> {
    const m = /^executors:(approve|reject):(m_[a-z2-7]{20}):(\d+)$/.exec(a.actionId);
    if (!m) return undefined;
    // An owner: one of the deployment's owner principals (or labelled owner by identity, as the stranger cards check).
    const who = a.origin.principal?.id;
    const owner = who !== undefined && (this.kernel.owner().principals.includes(who) || (a.origin.principal?.labels ?? []).includes('owner'));
    if (!who || !owner) return { ok: false, reason: 'not_owner' };
    const host = this.host();
    if (!host) return { ok: false, reason: 'unavailable' };
    const machine = host.enroll.machineById(m[2]!);
    const waiting = machine ? host.enroll.waitingJoin(machine.machine_id) : undefined;
    if (!machine || !waiting || String(waiting.joinedAt) !== m[3]) return { ok: false, reason: 'already_answered' };
    try {
      act(m[1] as 'approve' | 'reject', machine.name, `${who} (card)`);
    } catch (e) {
      if (e instanceof EnrollError) return { ok: false, reason: e.code };
      throw e;
    }
    return { ok: true };
  }

  /** The join a card showed was answered: the card says so, without buttons. */
  answered(j: WaitingJoin, outcome: string): void {
    const card = this.shown.get(this.key(j));
    if (!card) return;
    this.shown.delete(this.key(j));
    void Promise.resolve()
      .then(() => this.kernel.channelFor(card.route)?.edit?.(card.route, card.providerMessageId, { text: `${card.text}\n\n${outcome}` }, { operationId: `executors:answered:${this.key(j)}`, sequence: 1 }))
      .catch((e: Error) => this.kernel.log('warn', `executors: the approve card for ${j.name} was not updated: ${e.message}`));
  }
}

/** The client frame `machines` over the daemon's socket (`aio executor list --json`): its answer's value. */
export function askMachines(socket: string): Promise<{ ok: true; value: unknown } | { ok: false; code: string; message: string }> {
  return askFrame(socket, { v: PROTOCOL_VERSION, type: 'machines', id: 'machines' });
}

/** Send one command over the daemon's socket and read the answer. */
export function ask(socket: string, cmd: ExecutorCommand | ObserveCommand | SkillsCommand): Promise<{ ok: true; value: unknown } | { ok: false; code: string; message: string }> {
  return askFrame(socket, { v: PROTOCOL_VERSION, type: 'module.connect', id: 'executor', module: EXECUTORS_MODULE_ID, hello: cmd });
}

/** One frame over the daemon's socket, its first answer read. */
function askFrame(socket: string, frame: Record<string, unknown>): Promise<{ ok: true; value: unknown } | { ok: false; code: string; message: string }> {
  return new Promise((resolve) => {
    const sock = createConnection(socket);
    let buf = '';
    let settled = false;
    const done = (r: { ok: true; value: unknown } | { ok: false; code: string; message: string }) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(r);
    };
    sock.once('error', (e) => done({ ok: false, code: 'unreachable', message: `cannot reach the daemon at ${socket}: ${(e as NodeJS.ErrnoException).code ?? e.message} (is aio serve running?)` }));
    sock.once('connect', () => sock.write(encodeFrame(frame)));
    sock.on('data', (d: Buffer) => {
      buf += d.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      let r: { ok?: boolean; value?: unknown; error?: { code?: string; message?: string } };
      try {
        r = JSON.parse(buf.slice(0, nl));
      } catch {
        return done({ ok: false, code: 'bad_answer', message: 'the daemon answered something that is not JSON' });
      }
      done(r.ok === true ? { ok: true, value: r.value } : { ok: false, code: r.error?.code ?? 'error', message: r.error?.message ?? 'refused' });
    });
    sock.once('close', () => done({ ok: false, code: 'unreachable', message: 'the daemon closed the connection' }));
  });
}
