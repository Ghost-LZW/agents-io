import { createHash } from 'node:crypto';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { CatalogEntry, CatalogProvider, KernelNamedModel, ModelEntry } from '@agents-io/protocol';
import { isRoleModelId, RUN_ALIAS_KEY } from '@agents-io/protocol/lite';

/*
 * Feature `session.create.place` and `models` (docs/design/session-placement §2.2, §2.3; HOSTS
 * §4.20, §4.24; INVARIANTS PL-3, PL-5): the parts of a create that need nothing of the gateway.
 * Model names come from agents-io's own config (presets, harness instances, `id:`) and, where the
 * machine has one, its model resolver's catalog (`catalog`: what its list command prints); a name
 * is looked up per machine (a machine's own instances are `instance:<target>`), never across
 * machines (PL-3: agents-io never picks where a name is ready).
 */

/** A refused value of a create: a stable code, one human line, and what there is instead. */
export interface CreateRefusal {
  ok: false;
  code: string;
  message: string;
  detail?: Record<string, unknown>;
}

export const refusal = (code: string, message: string, detail?: Record<string, unknown>): CreateRefusal => ({ ok: false, code, message, ...(detail ? { detail } : {}) });

/**
 * Where a created session runs, kept with it (`daemon_flags` `place:<key>`): its machine, the
 * host-side instance its turns run on (`@<machine>/<target>` on another machine), the harness kind,
 * the executor's instance (`target`) and the directory as written for that machine.
 */
export interface PlaceRecord {
  machine: string;
  instance: string;
  kind?: string;
  target?: string;
  /** Another machine's directory as written (sent to its executor; `~` is its home). A local one's is the launch's. */
  cwd?: string;
  /** That directory as shown: as its executor answered `place.check` (home shortened, PL-1), else as written. */
  shown?: string;
  /** Its executor was too old to check the directory and instance first (`SessionCreateAnswer.checked: false`). */
  unchecked?: true;
  /** A create under a key its caller named (`sessionKey`): who and which `opId` made it (`createdBy`), so only their retry finds it again. */
  by?: string;
  /** The principal whose `session.create` made it: it holds the session (`ControlArgs.holder`, feature `session.config`) while every turn there is its own. */
  creator?: string;
  /** Monotonic generation of a scoped client key (`client_key_gen:<id>`) so revoking and re-issuing the same id never inherits old sessions (CK-3, CK-4). */
  creatorGen?: number;
  /**
   * Feature `session.pane`: it runs its harness's own terminal UI in a new herdr tab on its machine
   * (docs/design/session-placement §5), with an optional fixed label. An omitted label starts neutral.
   * `required: true` only when the caller passed `pane: "required"` (`--pane-required`); absent for
   * `pane: true`, machine defaults, and event-started sessions so a start-time tab failure falls back to headless.
   */
  pane?: { server?: string; managed?: true; label?: string; required?: true };
  /**
   * Its first open followed a conversation a module found running (`lanes.open` with `place` and
   * `resume`: a terminal a person started, adopted). Who started it, for display only
   * (`Placement.startedBy`, decision 68): nothing branches on it.
   */
  followed?: true;
}

export const placeFlag = (sessionKey: string): string => `place:${sessionKey}`;

export function parsePlace(v: string | undefined): PlaceRecord | undefined {
  if (!v) return undefined;
  try {
    const p = JSON.parse(v) as PlaceRecord;
    return typeof p?.machine === 'string' && typeof p.instance === 'string' ? p : undefined;
  } catch {
    return undefined;
  }
}

/** The adapter id of a session placed on `target` of `machine` (deterministic: its native id is found again after a restart). */
export const placedInstance = (machine: string, target: string): string => `@${machine}/${target}`;

/** `@<machine>/<target>` read back; undefined for any other name. */
export function parsePlacedInstance(name: string): { machine: string; target: string } | undefined {
  const m = /^@([^/]+)\/(.+)$/.exec(name);
  return m ? { machine: m[1]!, target: m[2]! } : undefined;
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/**
 * The key of a created session: `s:<agent>:<12 base32>`, from the principal and the create's
 * `opId`, so a retry after a crash finds the session the first attempt made (PL-5) instead of
 * minting a second one.
 */
export function createdSessionKey(agent: string, principal: string, opId: string): string {
  const h = createHash('sha256').update(`${principal}\u0000${opId}`).digest();
  let out = '';
  for (let i = 0; i < 12; i++) out += BASE32[h[i]! & 31];
  return `s:${agent}:${out}`;
}

/** Who made a session under a key they named, and with which `opId` (`PlaceRecord.by`): a retry after a crash finds its own session, anyone else's create is `session_exists`. */
export function createdBy(principal: string, opId: string): string {
  return createHash('sha256').update(JSON.stringify(['by', principal, opId])).digest('hex').slice(0, 24);
}

/** The first input's id of a created session: the same for every retry of the create. */
export function createdInputId(sessionKey: string): string {
  return `in_create_${createHash('sha256').update(sessionKey).digest('hex').slice(0, 24)}`;
}

/**
 * The owner's directory on this machine (an owner can start a harness there by hand anyway): `~`
 * expanded, it must be absolute and an existing directory (by realpath). Answers the realpath.
 */
export function checkLocalCwd(sent: string, home: string = homedir()): { ok: true; path: string } | CreateRefusal {
  const expanded = sent === '~' ? home : sent.startsWith('~/') ? join(home, sent.slice(2)) : sent;
  const no = (reason: string, why: string) => refusal('cwd_refused', `cwd ${sent} ${why} on this machine`, { reason, path: sent, machine: 'local' });
  if (!isAbsolute(expanded)) return no('not_absolute', 'is not an absolute path');
  let real: string;
  try {
    real = realpathSync(expanded);
  } catch {
    return no('missing', 'does not exist');
  }
  try {
    if (!statSync(real).isDirectory()) return no('not_a_directory', 'is not a directory');
  } catch {
    return no('missing', 'does not exist');
  }
  // As an executor checks it (`resolveCwd`): a harness must be able to read and enter it.
  try {
    accessSync(real, constants.R_OK | constants.X_OK);
  } catch {
    return no('unreadable', 'cannot be read');
  }
  return { ok: true, path: real };
}

/** One name a machine knows from agents-io's config (`models`, and what a create looks names up in). */
export interface ConfigName {
  native?: ModelEntry['native'];
  flavor?: string;
  /** As listed and as a create takes it: `preset:<p>`, `instance:<i>`. */
  name: string;
  source: 'preset' | 'instance';
  /** The bare name (the preset's, the instance's / target's). */
  bare: string;
  kind: string;
  model?: string;
  effort?: string;
  profile?: string;
  description?: string;
  /** Feature `session.context.limit` (SI-8): operator-configured context window on this harness instance. */
  contextWindow?: number;
  ready: boolean;
  why?: string;
}

/** What a name resolved to on a machine: the chosen name as kept with the session, and what it runs. */
export type ResolvedName =
  | {
      ok: true;
      named: KernelNamedModel;
      /** The kind it runs on; absent for an `id:` (any kind). */
      kind?: string;
      /** `preset`: the preset; `instance`: the instance (host) or target (other machine). */
      preset?: string;
      instance?: string;
      /** `id:`: the model id. */
      model?: string;
      /** `catalog`: the name as the machine's resolver lists it (bare, what `namedModel` carries). */
      catalog?: string;
      /** `catalog`: the provider its requests go through, as saved defaults name it (`catalogProviderKey`). */
      provider?: string;
      /** `catalog`: the machine's provider the name starts with, by its id there, when its resolver says one (`{kind: "provider", id}`). */
      machineProvider?: string;
      ready: boolean;
      why?: string;
    }
  | CreateRefusal;

/**
 * A machine's model resolver as asked for one listing or lookup (feature `models`): its names
 * (`ok`), its failure (`failed`: `model_source_failed` / `model_source_invalid`, with the error),
 * `none` (no resolver configured there), or `too_old` (that machine's executor does not answer
 * `models.list`). `at`: when it answered; `stale`: an away machine's last answer.
 */
export type CatalogView =
  | { state: 'ok'; entries: CatalogEntry[]; at?: number; stale?: boolean }
  | { state: 'failed'; error: { code: string; message: string; detail?: Record<string, unknown> }; at?: number; stale?: boolean }
  | { state: 'none'; at?: number; stale?: boolean }
  | { state: 'too_old' };

/** The bare names agents-io's config gives on a machine (a preset's, an instance's): a catalog name equal to one is reached as `catalog:<name>`. */
export function configBare(names: readonly ConfigName[]): Set<string> {
  return new Set(names.map((n) => n.bare));
}

/** A catalog name as listed and taken: bare, or `catalog:<name>` when a config name has the same bare name (config first, §9). */
export const catalogListed = (name: string, bare: ReadonlySet<string>): string => (bare.has(name) ? `catalog:${name}` : name);

/**
 * A model name on a machine: `id:<x>` passes `x` through; `preset:<p>` and `instance:<i>` name one
 * of `names`; `catalog:<c>` names one of the machine's catalog (`catalog`); a bare name is a preset,
 * else an instance, else a catalog name (agents-io's own config first, so every config name keeps
 * meaning what it did, with or without a resolver: docs/design/session-placement §9). Unknown:
 * `model_unknown` (`detail.sources`: the sources asked); a resolver that failed for a name no config
 * source has: its `model_source_failed` / `model_source_invalid`. A known name not ready there
 * resolves with `ready: false`; the caller refuses it `model_unavailable` after its other checks.
 *
 * `wantKind`: a harness kind named explicitly (`--harness`), to choose among catalog entries that
 * share a name on more than one harness (catalog-multi-harness: a machine's providers may list the
 * same model id on several). Undefined picks whichever entry the catalog lists first (its machine's
 * own default for that id); given, an exact-name entry of that kind wins, else an alt the catalog
 * names `<name>:<kind>`, else the default still, so a harness that
 * does not run it is refused by the caller (`harness_unavailable`), not here.
 */
export function resolveName(raw: string, machine: string, names: readonly ConfigName[], catalog?: CatalogView, wantKind?: string): ResolvedName {
  // A machine without a resolver (none there, or an executor too old to have one) is asked its config names only, as before.
  const asked = catalog && catalog.state !== 'too_old' && catalog.state !== 'none' ? ['config', 'catalog'] : ['config'];
  const unknown = (what: string, sources = asked) => refusal('model_unknown', `no model ${what} on ${machine} (aio models --on ${machine} lists them)`, { model: raw, machine, sources });
  if (raw.startsWith('id:')) {
    const id = raw.slice(3);
    if (!id) return unknown(raw);
    return { ok: true, named: { name: id, source: 'id' }, model: id, ready: true };
  }
  const fromCatalog = (name: string): ResolvedName => {
    if (!catalog || catalog.state === 'none') return unknown(raw);
    // A bare name is unknown there, as before (a misspelt config name is not blamed on the executor); a `catalog:` name is one it cannot resolve.
    if (catalog.state === 'too_old') return !raw.startsWith('catalog:') ? unknown(raw) : refusal('model_unavailable', `${machine}'s executor is too old to resolve model names; update it`, { model: raw, machine, reason: 'executor_too_old' });
    if (catalog.state === 'failed') return refusal(catalog.error.code, `${machine}: ${catalog.error.message}`, { ...catalog.error.detail, model: raw, machine });
    const exact = catalog.entries.filter((x) => x.name === name);
    let e = wantKind !== undefined ? exact.find((x) => x.harness === wantKind) : undefined;
    if (!e && wantKind !== undefined) e = catalog.entries.find((x) => x.name === `${name}:${wantKind}`);
    if (!e) e = exact[0];
    if (!e) return unknown(raw);
    return {
      ok: true,
      named: { name: e.name, source: 'catalog', kind: e.harness, ...(e.profile !== undefined ? { settingsName: e.profile } : {}), provider: catalogProviderKey(e.provider) },
      kind: e.harness,
      catalog: e.name,
      provider: catalogProviderKey(e.provider),
      ...(machineProviderOf(e.provider) !== undefined ? { machineProvider: machineProviderOf(e.provider) } : {}),
      ready: e.ready !== false,
      ...(e.ready === false ? { why: e.why ?? 'its catalog says so' } : {}),
    };
  };
  if (raw.startsWith('catalog:')) return fromCatalog(raw.slice(8));
  let hit: ConfigName | undefined;
  if (raw.startsWith('preset:')) hit = names.find((n) => n.source === 'preset' && n.bare === raw.slice(7));
  else if (raw.startsWith('instance:')) hit = names.find((n) => n.source === 'instance' && n.bare === raw.slice(9));
  else hit = names.find((n) => n.source === 'preset' && n.bare === raw) ?? names.find((n) => n.source === 'instance' && n.bare === raw);
  if (!hit) return /^(preset|instance):/.test(raw) ? unknown(raw, ['config']) : fromCatalog(raw);
  return {
    ok: true,
    named: hit.source === 'preset' ? { name: hit.bare, source: 'preset', settingsName: hit.profile ?? hit.bare } : { name: hit.name, source: 'instance' },
    kind: hit.kind,
    ...(hit.source === 'preset' ? { preset: hit.bare } : { instance: hit.bare }),
    ready: hit.ready,
    ...(hit.why !== undefined ? { why: hit.why } : {}),
  };
}

/** Whether a name may be a catalog name (the gateway asks the machine's resolver only for those): bare, or `catalog:`. */
export const mayBeCatalog = (raw: string): boolean => !/^(preset|instance|id):/.test(raw);

/**
 * The provider a catalog name goes through, as saved defaults name it (feature `settings.defaults`):
 * `endpoint:<name>` for an endpoint, `login` for the machine's sign-in, `catalog` when the resolver
 * says neither. An instance's own is `home:<instance>`.
 */
export function catalogProviderKey(v: unknown): string {
  const p = providerOf(v).provider;
  const own = machineProviderOf(v);
  if (own !== undefined) return own;
  if (p?.kind === 'endpoint') return `endpoint:${p.name ?? ''}`;
  if (p?.kind === 'login') return 'login';
  return 'catalog';
}

/**
 * A catalog entry's `provider` as `models` passes it on (`CatalogProvider`), when it has that shape: a kind and a name,
 * and for a machine's own provider (`kind: "provider"`) its id there, nothing else.
 */
function providerOf(v: unknown): { provider?: CatalogProvider } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const { kind, name } = v as { kind?: unknown; name?: unknown };
  if (typeof kind !== 'string' || !kind || kind.length > 32) return {};
  const id = machineProviderOf(v);
  return { provider: { kind, ...(typeof name === 'string' && name && name.length <= 200 ? { name } : {}), ...(id !== undefined ? { id } : {}) } };
}

/**
 * The machine's provider a catalog entry runs on (`{kind: "provider", id}`, a catalog built from what the machines
 * report): its id as that machine reported it, started as `session.create`'s `provider` is; undefined for any other.
 */
export function machineProviderOf(v: unknown): string | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const { kind, id } = v as { kind?: unknown; id?: unknown };
  return kind === 'provider' && typeof id === 'string' && id.length > 0 && id.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(id) ? id : undefined;
}

/** A catalog entry's own roles' models (`RunAliases`) as `models` passes them on: only roles and ids of that shape. */
function aliasesOf(v: unknown): { aliases?: Record<string, string> } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const key = new RegExp(RUN_ALIAS_KEY);
  const out: Record<string, string> = {};
  for (const [role, id] of Object.entries(v as Record<string, unknown>).slice(0, 8))
    if (key.test(role) && isRoleModelId(id)) out[role] = id;
  return Object.keys(out).length ? { aliases: out } : {};
}

/** `models`' catalog entries (`source: "catalog"`), as listed and taken (`catalogListed`); `otherHarness` against `sessionKind` (and explicit ACP `sessionFlavor`). */
export function catalogEntries(entries: readonly CatalogEntry[], q: { kind?: string; sessionKind?: string; sessionFlavor?: string }, bare: ReadonlySet<string>): ModelEntry[] {
  return entries
    .filter((e) => q.kind === undefined || e.harness === q.kind)
    .map((e) => ({
      name: catalogListed(e.name, bare),
      source: 'catalog',
      harness: e.harness,
      ...(e.model !== undefined ? { model: e.model } : {}),
      ...(e.effort !== undefined ? { effort: e.effort } : {}),
      ...(e.profile !== undefined ? { profile: e.profile } : {}),
      ...(e.description !== undefined ? { description: e.description } : {}),
      ...(e.contextWindow !== undefined ? { contextWindow: e.contextWindow } : {}),
      ...providerOf(e.provider),
      ...aliasesOf(e.aliases),
      ready: e.ready !== false,
      ...(e.ready === false ? { why: e.why ?? 'not ready' } : {}),
      ...(q.sessionKind !== undefined && e.harness !== q.sessionKind && (q.sessionFlavor === undefined || e.harness !== q.sessionFlavor) ? { otherHarness: true } : {}),
    }));
}

/** `models`' entries from the config names: instances first (a machine's own config is a choice), then presets; `otherHarness` against `kind`. */
export function modelEntries(names: readonly ConfigName[], q: { kind?: string; sessionKind?: string }): ModelEntry[] {
  const order = [...names.filter((n) => n.source === 'instance'), ...names.filter((n) => n.source === 'preset')];
  return order
    .filter((n) => q.kind === undefined || n.kind === q.kind)
    .map((n) => ({
      name: n.name,
      source: n.source,
      harness: n.kind,
      ...(n.flavor ? { flavor: n.flavor } : {}),
      ...(n.native ? { native: n.native } : {}),
      ...(n.model !== undefined ? { model: n.model } : {}),
      ...(n.effort !== undefined ? { effort: n.effort } : {}),
      ...(n.source === 'preset' ? { profile: n.profile ?? n.bare } : {}),
      ...(n.description !== undefined ? { description: n.description } : {}),
      ...(n.contextWindow !== undefined ? { contextWindow: n.contextWindow } : {}),
      ready: n.ready,
      ...(n.why !== undefined ? { why: n.why } : {}),
      ...(q.sessionKind !== undefined && n.kind !== q.sessionKind ? { otherHarness: true } : {}),
    }));
}

/** `aio models` / `/model list`: one line per name, `name  source  kind  model · effort  ready|not ready: why`. */
export function modelLines(models: readonly ModelEntry[]): string[] {
  const w = Math.max(4, ...models.map((m) => m.name.length));
  return models.map((m) => {
    const run = [m.model, m.effort].filter(Boolean).join(' · ');
    return `${m.name.padEnd(w)}  ${m.source.padEnd(8)}  ${m.harness.padEnd(11)}  ${run ? `${run}  ` : ''}${m.ready ? 'ready' : `not ready: ${m.why ?? 'unknown'}`}${m.otherHarness ? ' (other harness)' : ''}`;
  });
}
