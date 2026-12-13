import { createHash } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import {
  BindingAction,
  BindingTable,
  SOURCE_KINDS,
  SessionLaunch,
  SessionScope,
  errors,
  normalizeSourceKind,
  redactLine,
  restoreOne,
  routeKey,
  safeAttachmentLabel,
  type AgentScope,
  type AgentScopeChannel,
  type Binding,
  type BindingMatch,
  type Evidence,
  type IdentifyArgs,
  type IdentityEntry,
  type Identity,
  type InboundEnvelope,
  type InputMode,
  type InputRecord,
  type Origin,
  type Policy,
  type Principal,
  type RouteExplanation,
  type Watch,
  type WatchSource,
} from '@agents-io/protocol';
import { IdentityError, IdentityMap, OWNER_LABEL, checkIdentities, ownerIdentities, ownerPrincipalsOf, type IdentityRules } from './identity.js';
import { conversationRouteKey } from './policy.js';
import { titleFrom, type TopicCreateOptions, type TopicDraft, type TopicRecord, type TopicRegistry } from './topics.js';
import { contentText, matchesAgentEvent, matchesProvider, matchesSchedule, matchesWebhook } from './watch.js';

/*
 * Routing (docs/HOSTS.md §2, decisions 1–3). Every stamped input is matched
 * against the active binding tables — the local config table, at most one table
 * a host pushed, and the runtime watch rules — with fixed fields only. Every
 * matching rule applies (fan-out); per target session the strongest action wins
 * (dispatch > digest > context); `host` and `drop` stand on their own; an input
 * no rule matches is dropped. No model is ever called here: a rule that needs a
 * judgement hands the input to the host (`on: "host"`) or asks it synchronously
 * (`callout`). Every decision is explained and the explanation is persisted.
 *
 * A `host` rule may name a backend (`to`): the input is then queued for that
 * backend alone, once per backend named. A click on a message a backend sent
 * belongs to that backend: only its own rules can take it (PB-1). A message a
 * backend sent that a channel hands back is the deployment's own: no rule naming
 * that backend takes it, and for every other rule it is a self input (PB-8).
 */

export class RouterError extends Error {
  override name = 'RouterError';
  constructor(
    readonly code: 'invalid' | 'conflict' | 'task_agent' | 'unknown_agent' | 'stale_version' | 'unknown_backend',
    message: string,
  ) {
    super(message);
  }
}

/**
 * A named run configuration of the host app (harness instance, model, profile,
 * cwd, tools: the app keeps those). The router only needs its name, whether it
 * may be a binding target, and how its session keys are spelled.
 */
export interface AgentSpec {
  name: string;
  /** `task` agents only run through `run.start`: a table naming one is rejected. */
  mode?: 'interactive' | 'task';
  /** Session key of `session: "main"` (default `<name>:main`). */
  mainSession?: string;
  /** Prefix of resolved per-conversation / per-thread keys (default `<name>:`; `''` = the bare route key). */
  sessionPrefix?: string;
}

export type BindingSource = RouteExplanation['matched'][number]['source'];
type Effective = 'dispatch' | 'context' | 'digest';
export type CalloutOutcome = NonNullable<RouteExplanation['matched'][number]['callout']>['outcome'];
export type FrontOutcome = NonNullable<RouteExplanation['matched'][number]['front']>['outcome'];
export type MatchedCriteria = NonNullable<RouteExplanation['matched'][number]['matchedCriteria']>;

/** One target session of a routed input. */
export interface RouteDelivery {
  bindingId: string;
  source: BindingSource;
  on: Effective;
  /** Absent for watch rules: they name a session, not an agent. */
  agent?: string;
  sessionKey: string;
  /** Watch rules: the watch to deliver through (`WatchDispatcher.deliverWatch`). */
  watchId?: string;
  /** Digest rules of a table. */
  digest?: { everyMs: number; maxItems?: number };
  /** For the digest text. */
  note?: string;
  /** The rule's match, to describe a digest's source. */
  match?: BindingMatch;
  /** Legacy `Policy.admit` only. */
  mode?: InputMode;
  /** `session: "topic"`: the conversation's current topic this delivery resolved to. */
  topic?: { id: string; conversation: string; title?: string };
  /** A callout answer's launch for this session, as checked (`RouterOptions.launches`). */
  launch?: SessionLaunch;
  /** U21 (feature `callout.history`): the host said this dispatch hands no channel history (IN-9). */
  noHistory?: true;
  /** Effective reply mode for this delivery: `manual` suppresses the automatic final send. */
  reply?: 'auto' | 'manual';
}

/** The daemon's view of session launches (decision 7). */
export interface RouterLaunches {
  /**
   * Whether `launch` may apply to `sessionKey` (read-only; the session is pinned
   * when its lane opens): `applied` for a new session, `same` when it is already
   * pinned to it, else a refusal code (`launch_conflict`, `launch_not_allowed`, …).
   */
  check(a: { sessionKey: string; agent: string | undefined; launch: SessionLaunch }): { ok: true; outcome: 'applied' | 'same'; launch: SessionLaunch } | { ok: false; code: string; message: string };
  /** The session has a pinned launch (`callout.skipWhenPinned`). */
  pinned(sessionKey: string): boolean;
}

/** `RouteExplanation` plus why nothing was delivered, and when (not in the protocol type yet). */
export type Explanation = RouteExplanation & {
  at: number;
  /** `adapter`: the adapter marked the envelope a drop; `no_match`: no rule matched; `drop_rule`: only drop rules matched. */
  dropped?: 'adapter' | 'no_match' | 'drop_rule';
};

/** One host-queue entry of a routed input: the rule that put it there and the backend it is for (absent: the untargeted queue). */
export interface RouteHost {
  bindingId: string;
  source: BindingSource;
  to?: string;
  /** The rule's `tag`, copied to the queue item as written. */
  tag?: string;
}

export interface RouteDecision {
  /** One per target session: the strongest matching action for it. */
  deliveries: RouteDelivery[];
  /** Put into the host inbound queue: the first of `hosts`. */
  host?: RouteHost;
  /**
   * Every queue the input goes into: the first matching `host` rule per backend named
   * (`to`), and the first one naming none (the untargeted queue). Empty: not queued.
   */
  hosts: RouteHost[];
  explanation: Explanation;
}

/** A host's answer to a `route` callout; replaces the rule's `on` / `agent` / `session`. */
export interface CalloutAnswer {
  on: BindingAction;
  agent?: string;
  session?: SessionScope;
  /** Feature `session.launch`: how the session the input lands in is launched. */
  launch?: SessionLaunch;
  /** Feature `callout.history`: `false` = this dispatch hands no channel history (IN-9). */
  history?: boolean;
}

export type RouteCallout = (bindingId: string, input: InputRecord, envelope: InboundEnvelope) => Promise<CalloutAnswer>;

/** Arguments passed to `RouterOptions.resolveFront` for a rule with `session: "front"`. */
export interface FrontRequest {
  rule: string;
  agent?: string;
  input: InputRecord;
  envelope: InboundEnvelope;
}

/** Host's answer to a `front` callout (empty or `null` triggers fallback). */
export interface FrontAnswer {
  sessionKey?: string;
  agent?: string;
  reason?: string;
}

export type FrontResolver = (req: FrontRequest) => Promise<FrontAnswer | null | undefined>;

export interface RouterOptions {
  /** Every agent a rule may name. */
  agents: AgentSpec[];
  /**
   * Feature `session.role.address` (SI-12): the live session holding the owner's role `label` (a binding's
   * `session: { role }`), undefined when none does.
   */
  resolveRole?: (label: string) => string | undefined;
  /** Agent of dispatch/context/digest rules that name none. */
  defaultAgent?: string;
  /**
   * Default reply mode for bindings that omit `reply` (default `"auto"`). A deployment that wants
   * every channel answer sent explicitly by the agent sets `"manual"`; a rule can override with
   * `reply: "auto"`.
   */
  defaultReply?: 'auto' | 'manual';
  /** The local config table (e.g. `ownersTable(...)`). */
  config?: BindingTable;
  /** Runtime rules: every live watch is one binding (`watchBinding`). */
  watches?: { list(): Watch[] };
  /** Own bot accounts (`${channel}:${channelUserId}`): echoes, and who `mentions: ["self"]` means. */
  selfAccounts?: string[];
  agentAccounts?: string[];
  isSelfDeclared?: (declared: string) => boolean;
  /** SQLite file or `:memory:` (default) for the host table and explanations. Ignored when `db` is given. */
  path?: string;
  /** Share an open database (e.g. `SqliteSessionLog.db`); the router then never closes it. */
  db?: DatabaseSync;
  /**
   * The topic table (decision 6). Without one, `session: "topic"` resolves like
   * `per-thread` (one session per conversation, or per thread when there is one).
   */
  topics?: TopicRegistry;
  /** Answers rule callouts (the daemon forwards to the connected host). */
  routeCallout?: RouteCallout;
  /** Callout timeout when the rule names none (default 1500 ms). */
  calloutTimeoutMs?: number;
  /** Answers `session: "front"` resolution (the daemon forwards to the connected host's `front` hook). */
  resolveFront?: FrontResolver;
  /** Whether the connected host declared the `front` callout hook (default: `router.hostConnected`). */
  frontAvailable?: () => boolean;
  /** Timeout for `front` callout resolution (default 1500 ms). */
  frontTimeoutMs?: number;
  /** Global fallback session key for `session: "front"` rules without `fallbackSession` (default: target agent's `main`). */
  defaultFrontSession?: string;
  /** Whether a host is connected at start (default false: a persisted host table stays suspended until `setHostConnected(true)`). */
  hostConnected?: boolean;
  /**
   * Legacy: a host app's own `Policy.admit`. Honoured only while no table is
   * configured (no config table and no active host table); its verdict becomes a
   * single synthetic rule `legacy:admit`. Watches still apply as rules.
   */
  legacyAdmit?: Policy['admit'];
  now?: () => number;
  /** How long explanations are kept (default 7 days). */
  explainTtlMs?: number;
  log?: (level: 'debug' | 'info' | 'warn', msg: string) => void;
  /** Session launches (decision 7). Without it a callout answer with `launch` is an error. */
  launches?: RouterLaunches;
  /** The configured backends a rule's `to` may name (none: every `to` is `unknown_backend`). */
  backends?: readonly string[];
  /** Optional listener invoked synchronously after an explanation is persisted (`io.items`). */
  onRecord?: (e: Explanation) => void;
}

const DAY = 86_400_000;
const STRENGTH: Record<Effective, number> = { dispatch: 3, digest: 2, context: 1 };
const KINDS = new Set(['dm', 'group', 'thread', 'meeting', 'call', 'mail', 'other']);
const SOURCE_KIND_SET: ReadonlySet<string> = new Set(SOURCE_KINDS);
const NON_DM_KINDS = ['group', 'thread', 'meeting', 'call', 'mail', 'other'] as const;

/** Host table state for `bindings.get` and operators. */
export interface HostTableState {
  table: BindingTable;
  putAt: number;
  active: boolean;
  /** Why it is not active. */
  suspended?: 'expired' | 'host_down';
}

interface Rule {
  binding: Binding;
  source: BindingSource;
  watchId?: string;
}

/**
 * Deterministic router over the binding tables. Construct once per deployment;
 * `route` is safe to call concurrently (it only reads).
 */
export class Router {
  readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly now: () => number;
  private readonly agents = new Map<string, AgentSpec>();
  private readonly selfAccounts: Set<string>;
  private config: BindingTable | undefined;
  private host: { table: BindingTable; putAt: number } | undefined;
  private connected: boolean;
  private identities!: IdentityMap;
  private q: Record<'tablePut' | 'tableGet' | 'tableDel' | 'explainPut' | 'explainGet' | 'explainPrune' | 'convAgentGet' | 'convAgentPut' | 'convAgentDel', StatementSync>;
  private records = 0;
  private readonly backends: ReadonlySet<string>;

  constructor(private readonly o: RouterOptions) {
    this.backends = new Set(o.backends ?? []);
    for (const a of o.agents) {
      if (!a.name) throw new RouterError('invalid', 'agent without a name');
      if (this.agents.has(a.name)) throw new RouterError('invalid', `agent ${a.name} is defined twice`);
      this.agents.set(a.name, a);
    }
    if (o.defaultAgent !== undefined) this.target(o.defaultAgent, 'defaultAgent');
    this.now = o.now ?? Date.now;
    this.selfAccounts = new Set(o.selfAccounts ?? []);
    this.connected = o.hostConnected ?? false;
    this.ownsDb = !o.db;
    this.db = o.db ?? new DatabaseSync(o.path ?? ':memory:');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS router_tables (source TEXT PRIMARY KEY, json TEXT NOT NULL, put_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS router_explain (input_id TEXT PRIMARY KEY, at INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS router_explain_at ON router_explain (at);
      CREATE TABLE IF NOT EXISTS router_conversation_agents (conversation TEXT PRIMARY KEY, agent TEXT NOT NULL) WITHOUT ROWID;
    `);
    const p = (sql: string) => this.db.prepare(sql);
    this.q = {
      tablePut: p('INSERT INTO router_tables (source, json, put_at) VALUES (?, ?, ?) ON CONFLICT(source) DO UPDATE SET json = excluded.json, put_at = excluded.put_at'),
      tableGet: p('SELECT json, put_at FROM router_tables WHERE source = ?'),
      tableDel: p('DELETE FROM router_tables WHERE source = ?'),
      explainPut: p('INSERT INTO router_explain (input_id, at, json) VALUES (?, ?, ?) ON CONFLICT(input_id) DO UPDATE SET at = excluded.at, json = excluded.json'),
      explainGet: p('SELECT json FROM router_explain WHERE input_id = ?'),
      explainPrune: p('DELETE FROM router_explain WHERE at < ?'),
      convAgentGet: p('SELECT agent FROM router_conversation_agents WHERE conversation = ?'),
      convAgentPut: p('INSERT INTO router_conversation_agents (conversation, agent) VALUES (?, ?) ON CONFLICT(conversation) DO UPDATE SET agent = excluded.agent'),
      convAgentDel: p('DELETE FROM router_conversation_agents WHERE conversation = ?'),
    };
    if (o.config) this.validate(o.config, 'config');
    this.config = o.config && structuredClone(o.config);
    const row = this.q.tableGet.get('host') as { json: string; put_at: number } | undefined;
    if (row) {
      let version: string | undefined;
      restoreOne(
        'binding_table',
        'host',
        () => {
          const table = JSON.parse(row.json) as BindingTable;
          version = table?.version;
          this.validate(table, 'host');
          this.host = { table, putAt: row.put_at };
        },
        {
          ...(o.log ? { log: (_l, m) => o.log!('warn', m) } : {}),
          formatMessage: (f) => `persisted host table${version ? ` ${version}` : ''} no longer valid, ignored: ${f.reason}`,
        },
      );
    }
    this.rebuildIdentities();
  }

  // ---- tables -------------------------------------------------------------

  /** Replace the local config table (validated first; nothing changes when it is invalid). */
  setConfigTable(table: BindingTable | undefined): void {
    if (table) this.validate(table, 'config');
    this.config = table && structuredClone(table);
    this.rebuildIdentities();
  }

  configTable(): BindingTable | undefined {
    return this.config && structuredClone(this.config);
  }

  /**
   * Identities the embedder keeps on its own (e.g. people the owner let in, decision 15),
   * below the config and host maps: their entries win for the same channel identity.
   */
  setExtraIdentities(entries: IdentityEntry[]): void {
    this.extraIdentities = structuredClone(entries);
    this.rebuildIdentities();
  }

  private extraIdentities: IdentityEntry[] = [];

  /**
   * `bindings.put`: validate, then atomically replace the host table and persist
   * it. The same version again is a no-op. Throws `RouterError` (and keeps the
   * current table) when the table is invalid.
   */
  putHostTable(table: BindingTable): { version: string; previous?: string; changed: boolean } {
    this.validate(table, 'host');
    const previous = this.host?.table.version;
    if (this.host && previous === table.version && JSON.stringify(this.host.table) === JSON.stringify(table)) return { version: table.version, previous, changed: false };
    // HQ-5: decimal-integer versions (a counter, a ms timestamp) are ordered, so a late older
    // push never replaces a newer table. Other versions are opaque labels: any one replaces.
    if (previous !== undefined && olderVersion(table.version, previous)) {
      throw new RouterError('stale_version', `host table ${table.version} is older than the installed ${previous}; push a version above ${previous}`);
    }
    const putAt = this.now();
    this.q.tablePut.run('host', JSON.stringify(table), putAt);
    this.host = { table: structuredClone(table), putAt };
    this.rebuildIdentities();
    this.o.log?.('info', `host table ${table.version} installed${previous !== undefined ? ` (was ${previous})` : ''}: ${table.bindings.length} bindings, ${table.identities.length} identities`);
    return { version: table.version, ...(previous !== undefined ? { previous } : {}), changed: true };
  }

  /** Remove the host table (and its identities). */
  clearHostTable(): boolean {
    const had = !!this.host;
    this.q.tableDel.run('host');
    this.host = undefined;
    this.rebuildIdentities();
    return had;
  }

  hostTable(): HostTableState | undefined {
    if (!this.host) return undefined;
    const why = this.suspension();
    return { table: structuredClone(this.host.table), putAt: this.host.putAt, active: why === undefined, ...(why ? { suspended: why } : {}) };
  }

  /**
   * The daemon reports its host connection. While disconnected, a host table with
   * `onHostDown: "suspend"` (the default) is out of routing, its identities too;
   * callouts answer `no_host`.
   */
  setHostConnected(connected: boolean): void {
    if (this.connected === connected) return;
    this.connected = connected;
    this.rebuildIdentities();
    if (this.host) this.o.log?.('info', `host ${connected ? 'connected' : 'disconnected'}; host table ${this.host.table.version} ${this.suspension() ? 'suspended' : 'active'}`);
  }

  get hostConnected(): boolean {
    return this.connected;
  }

  private suspension(): HostTableState['suspended'] {
    const h = this.host?.table;
    if (!h) return undefined;
    if (h.expiresAt !== undefined && h.expiresAt <= this.now()) return 'expired';
    if (!this.connected && (h.onHostDown ?? 'suspend') === 'suspend') return 'host_down';
    return undefined;
  }

  private activeHost(): BindingTable | undefined {
    return this.host && this.suspension() === undefined ? this.host.table : undefined;
  }

  private rebuildIdentities(): void {
    const rules: IdentityRules = {
      ...(this.o.selfAccounts ? { selfAccounts: this.o.selfAccounts } : {}),
      ...(this.o.agentAccounts ? { agentAccounts: this.o.agentAccounts } : {}),
      ...(this.o.isSelfDeclared ? { isSelfDeclared: this.o.isSelfDeclared } : {}),
    };
    const host = this.activeHost();
    // Later maps win for the same channel identity: extra < config < host.
    this.identities = new IdentityMap([this.extraIdentities, this.config?.identities ?? [], host?.identities ?? []], rules);
    this.identitiesExpireAt = host?.expiresAt;
  }

  /** Active config and host identity layers in precedence order (module extra identities excluded). */
  identityLayers(): readonly (readonly IdentityEntry[])[] {
    return [this.config?.identities ?? [], this.activeHost()?.identities ?? []];
  }

  /**
   * Principal ids carrying `OWNER_LABEL` in the active config and host identity maps
   * (host entries replace config entries for the same channel identity; module extra
   * identities are excluded so a module never grants owner standing).
   */
  ownerPrincipals(): string[] {
    return ownerPrincipalsOf(this.identityLayers());
  }

  private identitiesExpireAt: number | undefined;

  /** Alias for `validate` (throws `RouterError` naming the first problem). */
  validateTable(table: BindingTable, source: 'config' | 'host' = 'config'): void {
    this.validate(table, source);
  }

  /** Throws `RouterError` naming the first problem. */
  validate(table: BindingTable, source: 'config' | 'host'): void {
    const errs = errors(BindingTable, table);
    if (errs.length) throw new RouterError('invalid', `invalid ${source} table: ${errs.slice(0, 3).join('; ')}`);
    const ids = new Set<string>();
    for (const b of table.bindings) {
      const where = `${source} table ${table.version}, binding ${JSON.stringify(b.id)}`;
      if (!b.id.trim()) throw new RouterError('invalid', `${source} table ${table.version}: binding with an empty id`);
      if (ids.has(b.id)) throw new RouterError('invalid', `${where}: id used twice`);
      ids.add(b.id);
      const actions = [b.on, ...(b.callout?.onFailure ? [b.callout.onFailure] : [])];
      if (actions.some(targets) || b.agent !== undefined) this.target(b.agent ?? this.o.defaultAgent, where);
      if (typeof b.session === 'object' && 'role' in b.session ? !b.session.role.trim() : typeof b.session === 'object' && !b.session.key.trim())
        throw new RouterError('invalid', `${where}: session.${typeof b.session === 'object' && 'role' in b.session ? 'role' : 'key'} is empty`);
      if (b.fallbackSession === 'front') throw new RouterError('invalid', `${where}: fallbackSession cannot be "front"`);
      if (typeof b.fallbackSession === 'object' && 'role' in b.fallbackSession ? !b.fallbackSession.role.trim() : typeof b.fallbackSession === 'object' && !b.fallbackSession.key.trim())
        throw new RouterError('invalid', `${where}: fallbackSession.${typeof b.fallbackSession === 'object' && 'role' in b.fallbackSession ? 'role' : 'key'} is empty`);
      if (actions.includes('digest') && !(b.digest && b.digest.everyMs > 0)) throw new RouterError('invalid', `${where}: digest needs digest.everyMs > 0`);
      if (b.digest?.maxItems !== undefined && !(b.digest.maxItems >= 1)) throw new RouterError('invalid', `${where}: digest.maxItems must be >= 1`);
      if (b.match.conversationKind !== undefined && !KINDS.has(b.match.conversationKind)) throw new RouterError('invalid', `${where}: unknown conversationKind`);
      if (b.match.sourceKind !== undefined) {
        for (const k of b.match.sourceKind) {
          if (!SOURCE_KIND_SET.has(k)) throw new RouterError('invalid', `${where}: unknown sourceKind ${JSON.stringify(k)}`);
        }
      }
      if (b.match.hop !== undefined) {
        const h = b.match.hop;
        if (typeof h !== 'object' || h === null || Array.isArray(h)) throw new RouterError('invalid', `${where}: match.hop must be an object`);
        if (h.min !== undefined && (!Number.isInteger(h.min) || h.min < 0)) throw new RouterError('invalid', `${where}: match.hop.min must be an integer >= 0`);
        if (h.max !== undefined && (!Number.isInteger(h.max) || h.max < 0)) throw new RouterError('invalid', `${where}: match.hop.max must be an integer >= 0`);
        if (h.eq !== undefined && (!Number.isInteger(h.eq) || h.eq < 0)) throw new RouterError('invalid', `${where}: match.hop.eq must be an integer >= 0`);
        if (h.min !== undefined && h.max !== undefined && h.min > h.max) throw new RouterError('invalid', `${where}: match.hop.min (${h.min}) must be <= match.hop.max (${h.max})`);
        if (h.min === undefined && h.max === undefined && h.eq === undefined) throw new RouterError('invalid', `${where}: match.hop must specify at least one of min, max, or eq`);
      }
      if (b.callout?.skipWhenPinned && !targets(b.on)) throw new RouterError('invalid', `${where}: callout.skipWhenPinned needs an on that targets a session (dispatch, context, digest)`);
      if (b.to !== undefined) {
        // `to` picks a backend's queue: a rule that can never queue for the host has no use for it.
        if (b.on !== 'host' && !b.callout) throw new RouterError('invalid', `${where}: to needs on: "host" or a callout`);
        if (!this.backends.has(b.to)) throw new RouterError('unknown_backend', `${where}: unknown backend ${JSON.stringify(b.to)} (backends: ${[...this.backends].join(', ') || 'none'})`);
      }
      // `tag` labels a queue item, so it is checked on the rules that can queue for the host. On any other
      // rule the key is not ours: tables carried one there before the feature, and still load (RT-1).
      if (b.tag !== undefined && taggable(b)) {
        if (typeof b.tag !== 'string' || b.tag.length < 1 || b.tag.length > TAG_MAX_LENGTH) throw new RouterError('invalid', `${where}: tag must be a string of 1 to ${TAG_MAX_LENGTH} characters`);
        if (/\p{Cc}/u.test(b.tag)) throw new RouterError('invalid', `${where}: tag has a control character`);
      }
    }
    try {
      checkIdentities(table.identities);
    } catch (e) {
      if (e instanceof IdentityError) throw new RouterError(e.code === 'conflict' ? 'conflict' : 'invalid', `${source} table ${table.version}: ${e.message}`);
      throw e;
    }
  }

  /** The agent a rule targets; throws for an unknown or task agent. */
  private target(name: string | undefined, where: string): AgentSpec {
    if (name === undefined) throw new RouterError('invalid', `${where}: no agent named and no defaultAgent`);
    const a = this.agents.get(name);
    if (!a) throw new RouterError('unknown_agent', `${where}: unknown agent ${JSON.stringify(name)} (agents: ${[...this.agents.keys()].join(', ') || 'none'})`);
    if (a.mode === 'task') throw new RouterError('task_agent', `${where}: agent ${JSON.stringify(name)} is a task agent; task agents only run through run.start and can not be a binding target`);
    return a;
  }

  // ---- identity -----------------------------------------------------------

  /**
   * Identify a sender with the active identity maps (config `owners` + the host
   * map; the host's entry wins for the same channel identity). Use it as
   * `Policy.identify`.
   */
  identify(a: IdentifyArgs): Identity {
    if (this.identitiesExpireAt !== undefined && this.identitiesExpireAt <= this.now()) this.rebuildIdentities();
    return this.identities.identify(a);
  }

  /** The principal of one of this deployment's agents (`IdentityMap.agentPrincipal`; the host map may name it). */
  agentPrincipal(agent: string): Principal {
    if (this.identitiesExpireAt !== undefined && this.identitiesExpireAt <= this.now()) this.rebuildIdentities();
    return this.identities.agentPrincipal(agent);
  }

  // ---- routing ------------------------------------------------------------

  /** Rules in evaluation order: config, host (when active), legacy admit (when no table), watches. */
  private rules(): Rule[] {
    const out: Rule[] = [];
    for (const binding of this.config?.bindings ?? []) out.push({ binding, source: 'config' });
    for (const binding of this.activeHost()?.bindings ?? []) out.push({ binding, source: 'host' });
    for (const w of this.o.watches?.list() ?? []) out.push({ binding: watchBinding(w), source: 'watch', watchId: w.id });
    return out;
  }

  private versions(): string[] {
    const h = this.activeHost();
    return [...(this.config ? [this.config.version] : []), ...(h ? [h.version] : [])];
  }

  /**
   * Route one stamped input. Does not record the explanation (`record` does),
   * so the caller can still settle the input id.
   *
   * `o.clickOf`: the backend that sent the message this click is on (the caller knows
   * who sent what). A click belongs to the sender of its message (PB-1): with `clickOf`
   * only rules `to` that backend take it, and only into its queue; without it no rule
   * naming a backend takes a click. Skipped rules are explained (`rejected.code:
   * "click_sender"`) and asked no callout. Inputs that are not clicks are not filtered.
   *
   * `o.echoOf`: the backends that delivered the message this input is (PB-8; never a click). It is
   * the deployment's own message handed back, not somebody speaking: it is routed as a self input
   * whatever `origin` says (rules need `includeSelf`, a dispatch is context), and no rule `to` one of
   * those backends takes it. Such a rule that matches apart from `includeSelf` is explained
   * (`rejected.code: "own_echo"`) and asked no callout; the explanation carries `echoOf`.
   */
  async route(env: InboundEnvelope, origin: Origin, input: InputRecord, o: { clickOf?: string; echoOf?: readonly string[] } = {}): Promise<RouteDecision> {
    const isClick = actionIdOf(env) !== undefined;
    const echoOf = new Set(isClick ? [] : (o.echoOf ?? []));
    // The echo is routed as what it is, also when the caller did not stamp it.
    if (echoOf.size && !origin.self) origin = { ...origin, self: true };
    const summary = explainSummary(env, input.source);
    const topic = explainTopic(env, input.source);
    const explanation: Explanation = {
      inputId: input.inputId,
      tableVersions: this.versions(),
      matched: [],
      principal: origin.principal?.id ?? null,
      evidence: origin.evidence,
      ...(input.source ? { source: input.source } : {}),
      channel: env.channel,
      account: env.account,
      conversationId: env.conversation.id,
      sender: env.sender.channelUserId,
      ...(topic ? { topic } : {}),
      ...(summary !== undefined ? { summary } : {}),
      at: this.now(),
    };
    if (echoOf.size) explanation.echoOf = { backends: [...echoOf] };
    // Auto-replies, bounces, bulk mail: not a message for anyone, not even a watch.
    if (env.admission === 'drop') return { deliveries: [], hosts: [], explanation: { ...explanation, dropped: 'adapter' } };

    const clickOf = isClick ? o.clickOf : undefined;
    // Why a rule does not get this click; undefined: it does (always, for an input that is not a click).
    const notForClick = (to: string | undefined): string | undefined => {
      if (!isClick) return undefined;
      if (clickOf !== undefined) return to === clickOf ? undefined : `the clicked message was sent by backend ${JSON.stringify(clickOf)}: only rules to it take the click`;
      return to !== undefined ? `the clicked message was not sent by backend ${JSON.stringify(to)}` : undefined;
    };
    const skipped = (r: Rule, on: BindingAction, message: string, callout?: Resolved['callout'], code = 'click_sender', matchedCriteria?: MatchedCriteria): Skipped => ({
      skipped: { bindingId: r.binding.id, source: r.source, on, ...(r.binding.to !== undefined ? { to: r.binding.to } : {}), ...tagOf(r.binding), ...(callout ? { callout } : {}), ...(matchedCriteria ? { matchedCriteria } : {}), rejected: { code, message } },
    });
    // PB-8: a rule naming the backend that delivered this message never gets its echo.
    const ownEcho = (r: Rule): boolean => r.binding.to !== undefined && echoOf.has(r.binding.to);

    const rules = this.rules();
    // Such a rule is skipped whether or not it asks for self inputs: it is listed when the rest of its match holds.
    const hits = rules.filter((r) => matches(ownEcho(r) ? { ...r.binding.match, includeSelf: true } : r.binding.match, env, origin, this.selfAccounts, input));
    // Callouts run in parallel so one slow host does not add up per rule. A rule the click or the echo is not for is never asked.
    const resolved: (Resolved | Skipped)[] = await Promise.all(
      hits.map((r) => {
        const mc = matchedCriteriaOf(r.binding.match, env, input);
        if (ownEcho(r)) return skipped(r, r.binding.on, `the message is one backend ${JSON.stringify(r.binding.to)} delivered itself: its echo is not queued for it`, undefined, 'own_echo', mc);
        const why = notForClick(r.binding.to);
        return why !== undefined ? skipped(r, r.binding.on, why, undefined, 'click_sender', mc) : this.resolve(r, env, input, mc);
      }),
    );
    // A click on a backend's message is that backend's alone: the legacy admit is not asked either.
    if (this.o.legacyAdmit && !this.config && !this.activeHost() && clickOf === undefined) resolved.unshift(await this.legacy(env, origin));

    const best = new Map<string, RouteDelivery>();
    const hosts: RouteHost[] = [];
    let counted = 0;
    for (let answered of resolved) {
      // A backend's click goes into its queue or nowhere: a callout that answered a session (or drop) does not take it.
      if (!('skipped' in answered) && clickOf !== undefined && answered.on !== 'host') {
        answered = skipped(answered, answered.on, `a click on a message backend ${JSON.stringify(clickOf)} sent can only be queued for it (on: "host")`, answered.callout, 'click_sender', answered.matchedCriteria);
      }
      if ('skipped' in answered) {
        explanation.matched.push(answered.skipped);
        continue;
      }
      counted++;
      let r = answered;
      let p = this.place(r, env, origin);
      if (r.launch !== undefined && p.delivery) {
        const c = this.o.launches
          ? this.o.launches.check({ sessionKey: p.delivery.sessionKey, agent: p.delivery.agent, launch: r.launch })
          : { ok: false as const, code: 'launch_unsupported', message: 'this router takes no session launches' };
        const shown = { ...(r.launch.cwd !== undefined ? { cwd: r.launch.cwd } : {}), envKeys: Object.keys(r.launch.env ?? {}).sort(), outcome: c.ok ? c.outcome : c.code };
        if (c.ok) p.delivery.launch = c.launch;
        else {
          // The answer counts as an error: the rule's failure mode applies, without the launch.
          this.o.log?.('warn', `callout for binding ${r.binding.id}: launch for ${p.delivery.sessionKey} refused: ${c.code}: ${c.message}`);
          r = r.failed!(c.code);
          p = this.place(r, env, origin);
        }
        p.entry.launch = shown;
      }
      const { on, entry, delivery: d } = p;
      if (d) {
        const prior = best.get(d.sessionKey);
        // Same session: the strongest action wins; on a tie the earlier rule (config before host before watches).
        // A launch rides along whichever delivery wins.
        if (!prior || STRENGTH[on as Effective] > STRENGTH[prior.on]) best.set(d.sessionKey, prior?.launch && !d.launch ? { ...d, launch: prior.launch } : d);
        else if (d.launch && !prior.launch) prior.launch = d.launch;
        // U21: the host's `history: false` rides along to whichever delivery wins, like a launch (only callout answers set it).
        if (d.noHistory) best.get(d.sessionKey)!.noHistory = true;
      } else if (on === 'host') {
        // One queue entry per backend named, and one for the rules naming none: the first matching rule of each.
        const to = r.binding.to;
        if (!hosts.some((h) => h.to === to)) hosts.push({ bindingId: r.binding.id, source: r.source, ...(to !== undefined ? { to } : {}), ...tagOf(r.binding) });
      }
      explanation.matched.push(entry);
    }
    const deliveries = [...best.values()];
    if (!deliveries.length && !hosts.length) {
      // Rules skipped for a click did not decide anything: without another match the input matched nothing.
      explanation.dropped = counted ? 'drop_rule' : 'no_match';
      if (!counted) this.o.log?.('debug', `input ${input.inputId} from ${origin.via} (${origin.principal?.id ?? 'unknown'}) matched no binding: dropped`);
    }
    return { deliveries, ...(hosts[0] ? { host: hosts[0] } : {}), hosts, explanation };
  }

  /**
   * Where a host redispatches a queued input (`inbound.redispatch`): the session
   * a `dispatch` rule (or with `on: "context"`, a module's, a `context` rule) for `agent` (default: the default agent) with `session`
   * (default `per-conversation`) would pick for this envelope, and `launch`
   * checked as a callout answer's would be. The origin is the one the input was
   * stamped with when it arrived; the deployment's own echo is recorded as
   * context, never a turn. Throws `RouterError` for an unknown or task agent, a
   * bad scope or a task run session key; a refused launch is `{ ok: false }`. Records nothing.
   */
  redirect(
    env: InboundEnvelope,
    origin: Origin,
    o: { inputId: string; agent?: string; session?: SessionScope; launch?: SessionLaunch; on?: 'dispatch' | 'context'; redispatchOf: NonNullable<Explanation['redispatchOf']> },
  ): { ok: true; delivery: RouteDelivery; explanation: Explanation } | { ok: false; code: string; message: string } {
    if (o.session !== undefined && errors(SessionScope, o.session).length) throw new RouterError('invalid', `session ${JSON.stringify(o.session)}`);
    if (o.session === 'front') throw new RouterError('invalid', 'inbound.redispatch does not support session: "front"');
    if (o.launch !== undefined && errors(SessionLaunch, o.launch).length) throw new RouterError('invalid', `launch ${JSON.stringify(Object.keys(o.launch ?? {}))}`);
    const agent = this.target(o.agent ?? this.o.defaultAgent, 'inbound.redispatch');
    const on = o.on ?? 'dispatch';
    if (on !== 'dispatch' && on !== 'context') throw new RouterError('invalid', `on ${JSON.stringify(on)}`);
    const r: Resolved = { binding: { id: REDISPATCH_RULE, match: {}, on }, source: 'host', on, agent: agent.name, ...(o.session !== undefined ? { session: o.session } : {}) };
    const { entry, delivery } = this.place(r, env, origin);
    if (!delivery) throw new RouterError('invalid', 'redispatch has no target session');
    if (delivery.sessionKey.startsWith('run:')) throw new RouterError('invalid', `${delivery.sessionKey} is a task run session key (task runs use run.start)`);
    if (o.launch !== undefined) {
      const c = this.o.launches
        ? this.o.launches.check({ sessionKey: delivery.sessionKey, agent: delivery.agent, launch: o.launch })
        : { ok: false as const, code: 'launch_unsupported', message: 'this router takes no session launches' };
      if (!c.ok) return c;
      delivery.launch = c.launch;
      entry.launch = { ...(o.launch.cwd !== undefined ? { cwd: o.launch.cwd } : {}), envKeys: Object.keys(o.launch.env ?? {}).sort(), outcome: c.outcome };
    }
    const summary = explainSummary(env, env.source);
    const topic = explainTopic(env, env.source);
    const explanation: Explanation = {
      inputId: o.inputId,
      tableVersions: this.versions(),
      matched: [entry],
      principal: origin.principal?.id ?? null,
      evidence: origin.evidence,
      ...(env.source ? { source: env.source } : {}),
      channel: env.channel,
      account: env.account,
      conversationId: env.conversation.id,
      sender: env.sender.channelUserId,
      ...(topic ? { topic } : {}),
      ...(summary !== undefined ? { summary } : {}),
      at: this.now(),
      redispatchOf: o.redispatchOf,
    };
    return { ok: true, delivery, explanation };
  }

  /** Where one resolved rule puts the input: its explanation entry and, for an action that targets a session, the delivery. */
  private place(r: Resolved, env: InboundEnvelope, origin: Origin): { on: BindingAction; entry: RouteExplanation['matched'][number]; delivery?: RouteDelivery } {
    let on = r.on;
    // Our own echoes are recorded at most, never start a turn: no rule can make the deployment loop on its output.
    if (origin.self && on === 'dispatch') on = 'context';
    const entry: RouteExplanation['matched'][number] = {
      bindingId: r.binding.id,
      source: r.source,
      on,
      ...(r.binding.to !== undefined ? { to: r.binding.to } : {}),
      ...tagOf(r.binding),
      ...(r.callout ? { callout: r.callout } : {}),
      ...(r.matchedCriteria ? { matchedCriteria: r.matchedCriteria } : {}),
    };
    if (!targets(on)) return { on, entry };
    let agent = r.watchId !== undefined || r.legacyKey !== undefined ? undefined : this.agents.get(r.agent ?? this.o.defaultAgent ?? '');
    // A flat conversation whose agent was chosen (`/agent`) goes to that agent, for every table rule (unless front resolution explicitly chose an agent).
    if (agent && !r.frontAgentExplicit && env.conversation.threadId === undefined) {
      const chosen = this.conversationAgent(topicConversation(env));
      if (chosen) agent = this.agents.get(chosen) ?? agent;
    }
    const scope =
      r.legacyKey !== undefined
        ? { sessionKey: r.legacyKey }
        : r.frontFallback
          ? this.frontFallbackScope(r.binding.fallbackSession, agent, env, on)
          : this.scope(r.session, agent, env, on);
    const sessionKey = scope.sessionKey;
    // A role's holder (SI-12) keeps the agent it runs as: the rule's agent does not claim it.
    if (r.legacyKey === undefined && !r.frontFallback && typeof r.session === 'object' && 'role' in r.session) agent = undefined;
    if (agent) entry.agent = agent.name;
    entry.sessionKey = sessionKey;
    if (r.frontFallback) {
      entry.front = {
        outcome: r.frontFallback.outcome,
        sessionKey,
        ...(agent ? { agent: agent.name } : {}),
        ...(r.frontFallback.reason !== undefined ? { reason: r.frontFallback.reason } : {}),
      };
    } else if (r.front) {
      entry.front = {
        outcome: 'resolved',
        sessionKey,
        ...(agent ? { agent: agent.name } : {}),
        ...(r.front.reason !== undefined ? { reason: r.front.reason } : {}),
      };
    }
    const replyMode = r.binding.reply ?? this.o.defaultReply ?? 'auto';
    const delivery: RouteDelivery = {
      bindingId: r.binding.id,
      source: r.source,
      on,
      sessionKey,
      ...(agent ? { agent: agent.name } : {}),
      ...(r.watchId !== undefined ? { watchId: r.watchId } : {}),
      ...(on === 'digest' && r.binding.digest ? { digest: r.binding.digest } : {}),
      ...(r.binding.note !== undefined ? { note: r.binding.note } : {}),
      ...(r.source !== 'watch' ? { match: r.binding.match } : {}),
      ...(r.mode ? { mode: r.mode } : {}),
      ...(scope.topic ? { topic: { id: scope.topic.id, conversation: scope.topic.conversation, ...(scope.topic.title !== undefined ? { title: scope.topic.title } : {}) } } : {}),
      ...(r.noHistory ? { noHistory: true as const } : {}),
      ...(replyMode === 'manual' ? { reply: 'manual' as const } : {}),
    };
    return { on, entry, delivery };
  }

  private frontFallbackScope(fallbackSession: SessionScope | undefined, agent: AgentSpec | undefined, env: InboundEnvelope, on: BindingAction): { sessionKey: string; topic?: TopicRecord } {
    if (fallbackSession !== undefined && fallbackSession !== 'front') return this.scope(fallbackSession, agent, env, on);
    if (this.o.defaultFrontSession !== undefined) return { sessionKey: this.o.defaultFrontSession };
    return this.scope('main', agent, env, on);
  }

  private async resolve(r: Rule, env: InboundEnvelope, input: InputRecord, matchedCriteria?: MatchedCriteria): Promise<Resolved> {
    const b = r.binding;
    const base: Resolved = {
      ...r,
      on: b.on,
      ...(b.agent !== undefined ? { agent: b.agent } : {}),
      ...(b.session !== undefined ? { session: b.session } : {}),
      ...(matchedCriteria ? { matchedCriteria } : {}),
    };
    let out: Resolved;
    if (!b.callout) {
      out = base;
    } else {
      const onFailure = b.callout.onFailure ?? 'host';
      const fail = (outcome: CalloutOutcome, reason?: string): Resolved => ({ ...base, on: onFailure, callout: { outcome, on: onFailure, ...(reason !== undefined ? { reason } : {}) } });
      // Once the rule's own session is pinned (a launch recorded), the rule routes alone: the host is asked once per session key.
      if (b.callout.skipWhenPinned && targets(b.on) && b.session !== 'front' && this.o.launches) {
        const key = this.scope(b.session, this.agents.get(b.agent ?? this.o.defaultAgent ?? ''), env, b.on, true).sessionKey;
        if (this.o.launches.pinned(key)) return { ...base, callout: { outcome: 'skipped_pinned', on: b.on } };
      }
      const call = this.o.routeCallout;
      if (!call || !this.connected) {
        out = fail('no_host');
      } else {
        const { raw: _raw, ...envelope } = env;
        let answer: CalloutAnswer | undefined;
        let failed: Resolved | undefined;
        try {
          answer = await withTimeout(call(b.id, input, envelope), b.callout.timeoutMs ?? this.o.calloutTimeoutMs ?? 1500);
        } catch (e) {
          this.o.log?.('warn', `callout for binding ${b.id} failed: ${(e as Error).message}`);
          failed = fail(e instanceof CalloutTimeout ? 'timeout' : 'error');
        }
        if (failed) {
          out = failed;
        } else {
          const bad = this.badAnswer(answer!, b);
          if (bad) {
            this.o.log?.('warn', `callout for binding ${b.id} answered badly: ${bad}`);
            out = fail('error', answer && typeof answer === 'object' && answer.launch !== undefined ? 'bad_launch' : undefined);
          } else {
            out = {
              ...base,
              on: answer!.on,
              ...(answer!.agent !== undefined ? { agent: answer!.agent } : {}),
              ...(answer!.session !== undefined ? { session: answer!.session } : {}),
              callout: { outcome: 'answered', on: answer!.on },
              ...(answer!.launch !== undefined ? { launch: answer!.launch, failed: (reason: string) => fail('error', reason) } : {}),
              ...(answer!.history === false ? { noHistory: true as const } : {}),
            };
          }
        }
      }
    }
    if (targets(out.on) && out.session === 'front') return this.resolveFront(out, env, input);
    return out;
  }

  private async resolveFront(res: Resolved, env: InboundEnvelope, input: InputRecord): Promise<Resolved> {
    const reqAgent = res.agent ?? this.o.defaultAgent;
    const fallback = (outcome: Exclude<FrontOutcome, 'resolved'>, reason?: string): Resolved => ({
      ...res,
      frontFallback: { outcome, ...(reason !== undefined && reason !== '' ? { reason } : {}) },
    });
    const call = this.o.resolveFront;
    if (!call || !this.connected || (this.o.frontAvailable && !this.o.frontAvailable())) {
      return fallback('fallback_no_host', !this.connected ? 'host offline' : 'host does not answer front');
    }
    const { raw: _raw, ...envelope } = env;
    let answer: FrontAnswer | null | undefined;
    try {
      answer = await withTimeout(
        call({ rule: res.binding.id, ...(reqAgent !== undefined ? { agent: reqAgent } : {}), input, envelope }),
        this.o.frontTimeoutMs ?? 1500,
      );
    } catch (e) {
      const msg = (e as Error).message;
      const code = (e as { code?: string })?.code;
      this.o.log?.('warn', `front callout for binding ${res.binding.id} failed: ${msg}`);
      if (e instanceof CalloutTimeout || code === 'timeout') return fallback('fallback_timeout', msg);
      if (code === 'no_host') return fallback('fallback_no_host', msg);
      return fallback('fallback_error', msg);
    }
    if (answer === null || answer === undefined) return fallback('fallback_empty');
    if (typeof answer !== 'object' || Array.isArray(answer)) {
      this.o.log?.('warn', `front callout for binding ${res.binding.id} answered badly: not an object`);
      return fallback('fallback_error', 'invalid front answer: not an object');
    }
    const reason = typeof answer.reason === 'string' && answer.reason.length > 0 ? answer.reason : undefined;
    if (answer.sessionKey !== undefined && typeof answer.sessionKey !== 'string') {
      return fallback('fallback_error', 'invalid front answer: sessionKey must be a string');
    }
    if (answer.agent !== undefined && typeof answer.agent !== 'string') {
      return fallback('fallback_error', 'invalid front answer: agent must be a string');
    }
    if (answer.sessionKey === undefined || !answer.sessionKey.trim()) {
      return fallback('fallback_empty', reason);
    }
    if (answer.sessionKey.startsWith('run:')) {
      return fallback('fallback_error', `${answer.sessionKey} is a task run session key`);
    }
    if (answer.agent !== undefined) {
      try {
        this.target(answer.agent, `front answer for ${res.binding.id}`);
      } catch (e) {
        this.o.log?.('warn', `front callout for binding ${res.binding.id} answered badly: ${(e as Error).message}`);
        return fallback('fallback_error', (e as Error).message);
      }
    }
    return {
      ...res,
      session: { key: answer.sessionKey },
      ...(answer.agent !== undefined ? { agent: answer.agent, frontAgentExplicit: true as const } : {}),
      front: { outcome: 'resolved', sessionKey: answer.sessionKey, ...(reason !== undefined ? { reason } : {}) },
    };
  }

  private badAnswer(a: CalloutAnswer, b: Binding): string | undefined {
    if (!a || typeof a !== 'object') return 'not an object';
    if (errors(BindingAction, a.on).length) return `on ${JSON.stringify(a.on)}`;
    if (a.session !== undefined && errors(SessionScope, a.session).length) return `session ${JSON.stringify(a.session)}`;
    if (a.on === 'digest' && !b.digest) return 'digest, but the rule has no digest settings';
    if (a.launch !== undefined) {
      if (errors(SessionLaunch, a.launch).length) return `launch ${JSON.stringify(Object.keys(a.launch ?? {}))}`;
      if (!targets(a.on)) return `launch with on ${JSON.stringify(a.on)} (only with an on that targets a session)`;
    }
    if (targets(a.on) || a.agent !== undefined) {
      try {
        this.target(a.agent ?? b.agent ?? this.o.defaultAgent, `callout answer for ${b.id}`);
      } catch (e) {
        return (e as Error).message;
      }
    }
    return undefined;
  }

  private async legacy(env: InboundEnvelope, origin: Origin): Promise<Resolved> {
    const a = await this.o.legacyAdmit!(env, origin);
    const binding: Binding = { id: 'legacy:admit', match: {}, on: a.action === 'dispatch' ? 'dispatch' : a.action === 'observe' ? 'context' : 'drop' };
    return {
      binding,
      source: 'config',
      on: binding.on,
      legacyKey: a.sessionKey ?? conversationRouteKey(env),
      ...(a.mode ? { mode: a.mode } : {}),
    };
  }

  /**
   * Session key of a scope for an agent (watch rules always name `{ key }`). For
   * `topic` this resolves (and on first use creates) the conversation's current topic.
   */
  sessionKey(scope: SessionScope | undefined, agent: AgentSpec | undefined, env: InboundEnvelope): string {
    return this.scope(scope, agent, env).sessionKey;
  }

  private scope(scope: SessionScope | undefined, agent: AgentSpec | undefined, env: InboundEnvelope, on?: BindingAction, peek = false): { sessionKey: string; topic?: TopicRecord } {
    const s = scope ?? 'per-conversation';
    // A role (feature `session.role.address`, SI-12): the live session holding it now; none: the role's address, where
    // the input is held for the role until a session is given it.
    if (typeof s === 'object' && 'role' in s) return { sessionKey: this.o.resolveRole?.(s.role) ?? `role:${s.role.trim()}` };
    if (typeof s === 'object') {
      if (!s.key.trim()) throw new RouterError('invalid', 'session.key must not be empty or blank');
      return { sessionKey: s.key };
    }
    const name = agent?.name ?? this.o.defaultAgent ?? 'default';
    if (s === 'main') return { sessionKey: agent?.mainSession ?? `${name}:main` };
    if (s === 'front') return { sessionKey: this.o.defaultFrontSession ?? agent?.mainSession ?? `${name}:main` };
    const prefix = agent?.sessionPrefix ?? `${name}:`;
    // Context (and digest items) of a flat conversation that keeps topics go where its turns go now, the current
    // topic, also from per-thread / per-conversation rules such as the default `observe-<kind>` (whose key is the first topic's).
    if (s !== 'topic' && on !== undefined && on !== 'dispatch' && env.conversation.threadId === undefined && this.o.topics) {
      const cur = this.o.topics.current(topicConversation(env), name);
      if (cur) return { sessionKey: cur.sessionKey };
    }
    // Threaded conversations keep one session per thread; without a topic table a topic is the conversation.
    if (s === 'per-thread' || (s === 'topic' && (env.conversation.threadId !== undefined || !this.o.topics))) return { sessionKey: prefix + conversationRouteKey(env) };
    const conversation = topicConversation(env);
    if (s === 'topic' && peek) {
      // Without creating or touching the topic: the current one's key, else the first topic's (the conversation's own).
      return { sessionKey: this.o.topics!.current(conversation, name)?.sessionKey ?? prefix + conversation };
    }
    if (s === 'topic') {
      const title = titleFrom(contentText(env.content, 400));
      const { topic, created } = this.o.topics!.ensureCurrent(conversation, name, this.topicKey(name, conversation), { ...(title !== undefined ? { title } : {}), titleSource: 'auto' });
      if (!created) this.o.topics!.touch(topic.sessionKey);
      return { sessionKey: topic.sessionKey, topic };
    }
    return { sessionKey: prefix + conversation };
  }

  /**
   * How an agent's topic sessions are spelled: the first topic of a conversation
   * keeps the conversation's own key (what `per-conversation` names, so a session
   * from before topics carries on as the first topic), later ones add `#<topicId>`.
   */
  topicKey(agentName: string, conversation: string) {
    const prefix = this.agents.get(agentName)?.sessionPrefix ?? `${agentName}:`;
    return ({ topicId, first }: { topicId: string; first: boolean }) => (first ? prefix + conversation : `${prefix}${conversation}#${topicId}`);
  }

  /**
   * The agent a flat conversation talks to, when someone chose one (`/agent`): its turns, topics
   * and context go to that agent instead of the rule's. Undefined: the rules decide.
   */
  conversationAgent(conversation: string): string | undefined {
    const a = (this.q.convAgentGet.get(conversation) as { agent: string } | undefined)?.agent;
    return a !== undefined && this.agents.get(a)?.mode !== 'task' && this.agents.has(a) ? a : undefined;
  }

  /** Choose the agent of a flat conversation (undefined: back to the rules). Throws for an unknown or task agent. */
  setConversationAgent(conversation: string, agent: string | undefined): void {
    if (agent === undefined) {
      this.q.convAgentDel.run(conversation);
      return;
    }
    this.target(agent, 'conversation agent');
    this.q.convAgentPut.run(conversation, agent);
  }

  /** Start a new topic in a conversation (it becomes current). Throws without a topic table. */
  newTopic(agentName: string, conversation: string, draft: TopicDraft, reason: 'user' | 'agent' | 'system', opts: TopicCreateOptions = {}) {
    if (!this.o.topics) throw new RouterError('invalid', 'no topic table');
    this.target(agentName, 'newTopic');
    return this.o.topics.create(conversation, agentName, this.topicKey(agentName, conversation), draft, reason, opts);
  }

  /** The topic table, when there is one. */
  get topics(): TopicRegistry | undefined {
    return this.o.topics;
  }

  // ---- inbox scopes (agent → inbound channels from bindings + watches) ----

  /**
   * List agent scopes (at most 64). Each scope id is `agent:<name>` (never contains `/`).
   * Optional `sessions` attaches `{ machineId, sessionId }` per agent when known.
   */
  listAgentScopes(o: { sessions?: Record<string, { machineId: string; sessionId: string }> } = {}): AgentScope[] {
    const out: AgentScope[] = [];
    for (const [name, spec] of this.agents) {
      if (spec.mode === 'task') continue;
      if (out.length >= 64) break;
      const safeId = `agent:${name.replace(/\//g, '_')}`.slice(0, 128);
      const sess = o.sessions?.[name];
      out.push({
        id: safeId,
        name: name.slice(0, 80),
        agent: name,
        ...(sess && sess.machineId && sess.sessionId ? { session: { machineId: sess.machineId, sessionId: sess.sessionId } } : {}),
      });
    }
    return out;
  }

  /**
   * Resolve every inbound channel/source that routes or watches into `scopeOrAgent`
   * (either `agent:<name>` or bare `<name>`). Returns `undefined` when the agent is unknown.
   */
  agentInboundChannels(
    scopeOrAgent: string,
    o: { watches?: readonly Watch[]; sessionKeys?: Iterable<string>; connectorSource?: string } = {},
  ): AgentScopeChannel[] | undefined {
    const agentName = scopeOrAgent.startsWith('agent:') ? scopeOrAgent.slice('agent:'.length) : scopeOrAgent;
    const spec = this.agents.get(agentName);
    if (!spec || spec.mode === 'task') return undefined;

    const connectorSource = o.connectorSource ?? 'agentsio';
    const seen = new Set<string>();
    const out: AgentScopeChannel[] = [];
    const push = (entry: AgentScopeChannel) => {
      if (out.length >= 256) return;
      const key = `${entry.source}\0${entry.id ?? ''}\0${entry.channel ?? ''}\0${entry.provider ?? ''}\0${entry.webhook ?? ''}\0${entry.schedule ?? ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(entry);
    };

    const activeTables: BindingTable[] = [];
    if (this.config) activeTables.push(this.config);
    const ht = this.hostTable();
    if (ht?.active) activeTables.push(ht.table);

    for (const table of activeTables) {
      for (const b of table.bindings) {
        if (!targets(b.on)) continue;
        const targetAgent = b.agent ?? this.o.defaultAgent;
        if (targetAgent !== agentName) continue;
        push(channelEntryFromMatch(b.match, connectorSource, 'binding', b.id));
      }
    }

    const prefix = spec.sessionPrefix ?? `${spec.name}:`;
    const mainKey = spec.mainSession ?? `${spec.name}:main`;
    const pinnedKeys = new Set(o.sessionKeys ?? []);
    const watches = o.watches ?? this.o.watches?.list() ?? [];
    for (const w of watches) {
      const sk = w.target.sessionKey;
      const belongs =
        sk === mainKey ||
        sk === agentName ||
        (prefix !== '' && sk.startsWith(prefix)) ||
        pinnedKeys.has(sk);
      if (!belongs) continue;
      const m = watchBinding(w).match;
      push(channelEntryFromMatch(m, connectorSource, 'watch', w.id));
    }

    return out;
  }

  // ---- explanations -------------------------------------------------------

  /** Underlying SQLite handle for composed read models (`io.items`). */
  get explanationDb(): DatabaseSync {
    return this.db;
  }

  /** Persist an explanation (`explain` finds it after a restart too). */
  record(e: Explanation): void {
    this.q.explainPut.run(e.inputId, e.at, JSON.stringify(e));
    if (++this.records % 1000 === 0) this.q.explainPrune.run(this.now() - (this.o.explainTtlMs ?? 7 * DAY));
    if (this.o.onRecord) {
      try {
        this.o.onRecord(e);
      } catch {
        // best effort
      }
    }
  }

  /** Why an input went where it went (`aio explain <inputId>`). */
  explain(inputId: string): Explanation | undefined {
    const row = this.q.explainGet.get(inputId) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as Explanation) : undefined;
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}

/** A matching rule that did not get the input (a click that belongs to another sender): only its explanation entry. */
interface Skipped {
  skipped: RouteExplanation['matched'][number];
}

interface Resolved extends Rule {
  on: BindingAction;
  agent?: string;
  session?: SessionScope;
  callout?: { outcome: CalloutOutcome; on: BindingAction; reason?: string };
  matchedCriteria?: MatchedCriteria;
  front?: { outcome: 'resolved'; sessionKey: string; reason?: string };
  frontFallback?: { outcome: Exclude<FrontOutcome, 'resolved'>; reason?: string };
  frontAgentExplicit?: true;
  /** A callout answer's launch, and the rule's failure mode should it be refused. */
  launch?: SessionLaunch;
  failed?: (reason: string) => Resolved;
  /** U21: the callout answer said `history: false`. */
  noHistory?: true;
  /** Legacy admit: the session it named. */
  legacyKey?: string;
  mode?: InputMode;
}

/** Route key of the conversation an envelope belongs to, without thread: what topics are kept per. */
export function topicConversation(env: InboundEnvelope): string {
  return routeKey({ channel: env.channel, account: env.account, conversationId: env.conversation.id });
}

/** Binding id of an `inbound.redispatch` delivery in `explain`. */
export const REDISPATCH_RULE = 'host:redispatch';

/** Compact a conversation channel id to at most 128 UTF-8 bytes, matching connector `channelIDOf`. */
function stableScopeChannelId(channel: string, account: string, conversation: string): string {
  const raw = `${channel}:${account}:${conversation}`;
  if (Buffer.byteLength(raw, 'utf8') <= 128) return raw;
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 32);
  const maxPrefix = 128 - hash.length - 1;
  const prefix = channel.slice(0, Math.max(0, maxPrefix));
  return prefix ? `${prefix}:${hash}` : hash;
}

function channelEntryFromMatch(
  m: BindingMatch,
  connectorSource: string,
  from: 'binding' | 'watch',
  ruleId: string,
): AgentScopeChannel {
  let id: string | undefined;
  const channel = m.channel;
  const account = m.account;
  const conversation = m.conversation;
  // Emit an exact channel id only when channel, account and conversation are all explicitly fixed;
  // omit id for account-unspecified, provider-only, webhook, or broader rules so connectors can expand
  // them against observed places without assuming account "default" or guessing conversation ids.
  if (channel && account && conversation && !KINDS.has(conversation)) {
    id = stableScopeChannelId(channel, account, conversation);
  } else if (m.provider && m.provider !== '*' && conversation && !KINDS.has(conversation)) {
    id = stableScopeChannelId('provider', m.provider, conversation);
  }
  return {
    source: connectorSource,
    ...(id !== undefined ? { id } : {}),
    ...(channel !== undefined ? { channel } : {}),
    ...(account !== undefined ? { account } : {}),
    ...(conversation !== undefined ? { conversation } : {}),
    ...(m.conversationKind !== undefined ? { conversationKind: m.conversationKind } : {}),
    ...(m.provider !== undefined ? { provider: m.provider } : {}),
    ...(m.webhook !== undefined ? { webhook: m.webhook } : {}),
    ...(m.schedule !== undefined ? { schedule: m.schedule } : {}),
    from,
    ruleId,
  };
}

const targets = (on: BindingAction): on is Effective => on === 'dispatch' || on === 'context' || on === 'digest';

/** The longest `Binding.tag` (RT-1). */
const TAG_MAX_LENGTH = 128;
/** A rule that can queue for the host: only there `to` and `tag` mean something. */
const taggable = (b: Binding): boolean => b.on === 'host' || b.callout !== undefined;
/** The rule's `tag` where it is one (validated at load); a `tag` key on any other rule is ignored: not copied, not explained. */
const tagOf = (b: Binding): { tag?: string } => (typeof b.tag === 'string' && taggable(b) ? { tag: b.tag } : {});

/** `v` is older than `than`: both are decimal integers and `v` is smaller. */
function olderVersion(v: string, than: string): boolean {
  const dec = /^\d{1,30}$/;
  return dec.test(v) && dec.test(than) && BigInt(v) < BigInt(than);
}

class CalloutTimeout extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<never>((_, reject) => (t = setTimeout(() => reject(new CalloutTimeout(`no answer within ${ms} ms`)), ms)))]).finally(() => clearTimeout(t));
}

// ---- matching -------------------------------------------------------------

/** The action id of a card click (`event` named `action`), if the input is one. */
export function actionIdOf(env: InboundEnvelope): string | undefined {
  for (const c of env.content) if (c.type === 'event' && c.name === 'action' && typeof c.data.actionId === 'string') return c.data.actionId;
  return undefined;
}

/**
 * Whether a message addresses this deployment (`mentions: ["self"]`): it
 * @-mentions one of our own accounts, or the adapter says so with its admission
 * hint (`dispatch`: a DM, an @ of the bot, a card click). An adapter that gives
 * no hint (mail to the deployment's mailbox, a bridge) delivers what is meant
 * for the deployment; `observe` means it is not addressed (a group message
 * without an @ of the bot, our own mail coming back).
 */
export function addressesSelf(env: InboundEnvelope, selfAccounts: ReadonlySet<string>): boolean {
  if ((env.mentions ?? []).some((m) => selfAccounts.has(`${env.channel}:${m.id}`))) return true;
  return env.admission !== 'observe';
}

/** Fixed-field match: every field the rule sets must hold. Empty lists count as unset. */
export function matches(m: BindingMatch, env: InboundEnvelope, origin: Origin, selfAccounts: ReadonlySet<string> = new Set(), input?: InputRecord): boolean {
  if (origin.self && !m.includeSelf) return false;
  const src = input?.source ?? env.source;
  if (m.channel !== undefined && m.channel !== env.channel) return false;
  if (m.provider !== undefined && !matchesProvider(m.provider, env, src)) return false;
  if (m.webhook !== undefined && !matchesWebhook(m.webhook, env, src)) return false;
  if (m.schedule !== undefined && !matchesSchedule(m.schedule, env, origin)) return false;
  if (m.agentEvent !== undefined && !matchesAgentEvent(m.agentEvent, env, origin)) return false;
  if (m.account !== undefined && m.account !== env.account) return false;
  if (m.conversation !== undefined && m.conversation !== env.conversation.id) return false;
  if (m.conversationKind !== undefined && m.conversationKind !== env.conversation.kind) return false;
  if (m.senders?.length && !m.senders.includes(env.sender.channelUserId)) return false;
  if (m.labels?.length && !m.labels.some((l) => origin.principal?.labels.includes(l))) return false;
  if (m.principal !== undefined && origin.principal?.id !== m.principal) return false;
  if (m.known !== undefined && (origin.principal !== null) !== m.known) return false;
  if (m.mentions?.length) {
    const ids = new Set((env.mentions ?? []).map((x) => x.id));
    if (!m.mentions.some((x) => (x === 'self' ? addressesSelf(env, selfAccounts) : ids.has(x)))) return false;
  }
  if (m.keywords?.length) {
    const text = contentText(env.content, Number.POSITIVE_INFINITY).toLowerCase();
    if (!m.keywords.some((k) => k && text.includes(k.toLowerCase()))) return false;
  }
  if (m.actionPrefix !== undefined) {
    const id = actionIdOf(env);
    if (id === undefined || !id.startsWith(m.actionPrefix)) return false;
  }
  if (m.sourceKind?.length) {
    const kind = normalizeSourceKind(src?.kind);
    if (!m.sourceKind.includes(kind)) return false;
  }
  if (m.chainId !== undefined) {
    const chain = input ? (input.cause?.chain ?? input.source?.chainId) : env.source?.chainId;
    if (chain !== m.chainId) return false;
  }
  if (m.hop !== undefined) {
    const hop = input ? (input.cause?.hop ?? input.source?.hop ?? 0) : (env.source?.hop ?? 0);
    if (m.hop.eq !== undefined && hop !== m.hop.eq) return false;
    if (m.hop.min !== undefined && hop < m.hop.min) return false;
    if (m.hop.max !== undefined && hop > m.hop.max) return false;
  }
  return true;
}

/** Records the extended match criteria that matched on a rule (undefined when none of them were used). */
function matchedCriteriaOf(m: BindingMatch, env: InboundEnvelope, input: InputRecord): MatchedCriteria | undefined {
  const src = input.source ?? env.source;
  const out: MatchedCriteria = {};
  let any = false;
  if (m.sourceKind?.length) {
    out.sourceKind = normalizeSourceKind(src?.kind);
    any = true;
  }
  if (m.provider !== undefined) {
    out.provider = m.provider;
    any = true;
  }
  if (m.webhook !== undefined) {
    out.webhook = m.webhook;
    any = true;
  }
  if (m.chainId !== undefined) {
    out.chainId = m.chainId;
    any = true;
  }
  if (m.hop !== undefined) {
    out.hop = input.cause?.hop ?? input.source?.hop ?? 0;
    any = true;
  }
  return any ? out : undefined;
}

/**
 * A watch as a runtime binding: its source and filters as the match, its mode
 * as the action (`trigger` → `dispatch`), its target as the session. A source
 * `conversation` naming a kind (`group`, …) matches that kind.
 */
export function watchBinding(w: Watch): Binding {
  const s = w.source;
  const f = w.filter;
  const kindName = s.conversation !== undefined && KINDS.has(s.conversation) ? s.conversation : undefined;
  const match: BindingMatch = {
    ...(s.channel !== undefined ? { channel: s.channel } : {}),
    ...(s.provider !== undefined ? { provider: s.provider } : {}),
    ...(s.webhook !== undefined ? { webhook: s.webhook } : {}),
    ...(s.schedule !== undefined ? { schedule: s.schedule } : {}),
    ...(s.agentEvent !== undefined ? { agentEvent: { ...s.agentEvent } } : {}),
    ...(s.account !== undefined ? { account: s.account } : {}),
    ...(s.conversation !== undefined && kindName === undefined ? { conversation: s.conversation } : {}),
    ...(s.conversationKind !== undefined || kindName !== undefined ? { conversationKind: (s.conversationKind ?? kindName) as BindingMatch['conversationKind'] } : {}),
    ...(s.senders?.length ? { senders: [...s.senders] } : {}),
    ...(f?.keywords?.length ? { keywords: [...f.keywords] } : {}),
    ...(f?.mentions?.length ? { mentions: [...f.mentions] } : {}),
    ...(f?.excludeSelf === false ? { includeSelf: true } : {}),
  };
  // A source naming a kind as its conversation and another kindName as conversationKind matches nothing (as matchesSource).
  if (kindName !== undefined && s.conversationKind !== undefined && s.conversationKind !== kindName) match.conversation = '\u0000never';
  return {
    id: `watch:${w.id}`,
    match,
    on: w.mode === 'trigger' ? 'dispatch' : w.mode,
    session: { key: w.target.sessionKey },
    ...(w.digest ? { digest: w.digest } : {}),
    ...(w.note !== undefined ? { note: w.note } : {}),
  };
}

/** Describe a rule's match as a watch source (digest text). */
export function sourceOf(m: BindingMatch | undefined): WatchSource {
  return {
    ...(m?.channel !== undefined ? { channel: m.channel } : !m?.provider && !m?.webhook && !m?.schedule && !m?.agentEvent ? { channel: '*' } : {}),
    ...(m?.provider !== undefined ? { provider: m.provider } : {}),
    ...(m?.webhook !== undefined ? { webhook: m.webhook } : {}),
    ...(m?.schedule !== undefined ? { schedule: m.schedule } : {}),
    ...(m?.agentEvent !== undefined ? { agentEvent: m.agentEvent } : {}),
    ...(m?.account !== undefined ? { account: m.account } : {}),
    ...(m?.conversation !== undefined ? { conversation: m.conversation } : {}),
    ...(m?.conversationKind !== undefined && m.conversationKind !== 'call' ? { conversationKind: m.conversationKind } : {}),
    ...(m?.senders?.length ? { senders: m.senders } : {}),
  };
}

// ---- the default table ----------------------------------------------------

export interface DefaultBindingsOptions {
  /** The agent every default rule targets. */
  agent: string;
  /** Put every owner DM into this one session instead of one per conversation. */
  ownerSessionKey?: string;
  /** Label of the owner (default `owner`). */
  label?: string;
}

/**
 * The single-owner defaults (POSITIONING §4) as rules, in place of the old
 * `defaultPolicy.admit`:
 *
 * - `default:owner-dm` — the owner's DM starts a turn in the DM's current topic (in `ownerSessionKey` when set),
 *   unless the adapter marks it not addressed (`observe`, e.g. a reaction): then `default:observe-dm` records it as context there;
 * - `default:owner-<kind>` — the owner addressing the deployment anywhere else
 *   (`mentions: ["self"]`: an @ of the bot, or an adapter that hints `dispatch` or nothing) starts a turn there;
 * - `default:observe-<kind>` — anything else outside DMs is recorded as context of that conversation's session.
 *
 * Unknown senders' DMs and our own echoes match nothing and are dropped.
 * Sessions are per thread (`channel:account:conversation[:thread]` plus the agent's prefix); the
 * owner's DM is per topic (its first topic has the DM's own key, later ones `#<topicId>`).
 */
export function defaultBindings(o: DefaultBindingsOptions): Binding[] {
  const label = o.label ?? OWNER_LABEL;
  const out: Binding[] = [
    {
      id: 'default:owner-dm',
      // `self`: everything in a DM unless the adapter says it is not addressed (`observe`: a reaction).
      match: { conversationKind: 'dm', labels: [label], mentions: ['self'] },
      on: 'dispatch',
      agent: o.agent,
      // One topic at a time in a flat DM (decision 6); a DM thread stays its own session.
      session: o.ownerSessionKey ? { key: o.ownerSessionKey } : 'topic',
      note: 'the owner talking to the deployment directly',
    },
    {
      id: 'default:observe-dm',
      // What the owner does in the DM that is not addressed to the deployment (RT-2): context only.
      match: { conversationKind: 'dm', labels: [label] },
      on: 'context',
      agent: o.agent,
      // Context of a flat DM goes to its current topic (`scope`).
      session: o.ownerSessionKey ? { key: o.ownerSessionKey } : 'per-conversation',
      note: 'the owner\'s DM activity not addressed to the deployment (a reaction)',
    },
  ];
  for (const kind of NON_DM_KINDS) {
    out.push({ id: `default:owner-${kind}`, match: { conversationKind: kind, labels: [label], mentions: ['self'] }, on: 'dispatch', agent: o.agent, session: 'per-thread' });
    out.push({ id: `default:observe-${kind}`, match: { conversationKind: kind }, on: 'context', agent: o.agent, session: 'per-thread' });
  }
  return out;
}

export interface OwnersTableOptions extends DefaultBindingsOptions {
  /** `${channel}:${channelUserId}` of every owner. */
  owners: string[];
  /** Evidence an owner's input must carry (default `platform_signed`, `dkim_pass`). */
  ownerEvidence?: Evidence[];
  version?: string;
}

/** The local `owners` config as a table: the smallest identity map plus the default rules. */
export function ownersTable(o: OwnersTableOptions): BindingTable {
  return {
    version: o.version ?? 'config',
    bindings: defaultBindings(o),
    identities: ownerIdentities(o.owners, o.ownerEvidence),
  };
}

// Preserve a provider's work id through live delivery, redispatch and restart. Never project
// unrestricted context or interpret an external label as a routing instruction or authority.
function explainTopic(env: InboundEnvelope, source?: InputRecord['source']): string | undefined {
  const raw = source?.kind === 'extension_event' ? env.context?.topic : undefined;
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 256 || /[\x00-\x1f\x7f-\x9f]/.test(raw)) return;
  const topic = redactLine(raw.trim());
  return topic.length <= 256 ? topic : undefined;
}

/** Short redacted single-line summary of an inbound envelope (`<= 240` chars, control chars stripped). */
function explainSummary(env: InboundEnvelope, source?: InputRecord['source']): string | undefined {
  const clean = (s: string, max: number): string => {
    const out = redactLine(s).replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
    return out.length > max ? `${out.slice(0, max - 1)}…` : out;
  };
  const rawText = contentText(env.content, 512);
  const cleaned = clean(rawText, 240);
  if (cleaned) return cleaned;
  const clickId = actionIdOf(env);
  if (clickId) return `[action:${clean(clickId, 80)}]`;
  for (const b of env.content) {
    if (b.type === 'image') return '[image]';
    if (b.type === 'file') {
      const safeName = safeAttachmentLabel(b.name, 80);
      return safeName ? `[file:${safeName}]` : '[file]';
    }
    if (b.type === 'audio') return '[audio]';
    if (b.type === 'event') return b.name ? `[event:${clean(b.name, 80)}]` : '[event]';
  }
  if (source?.kind === 'webhook' || source?.webhook !== undefined) {
    return source.webhook ? `[webhook:${clean(source.webhook, 80)}]` : '[webhook]';
  }
  return undefined;
}
