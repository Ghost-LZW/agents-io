import { randomUUID } from 'node:crypto';
import type { ContentBlock, KernelContext, ModuleResolveContext, Origin, Principal } from '@agents-io/protocol';

/*
 * The hub as a client of the daemon: who it is, what it may read and write, and how its actions are
 * stamped. The rules are those of the daemon's own north endpoints (ID-10, CF-10), kept here because a
 * plugin uses only the public module contract (`@agents-io/protocol`): one principal, kind `peer`,
 * always `external:…`, never an owner; `read` / `input` scopes over session keys, plus the sessions
 * it opened itself. The kernel holds the same line on its side whatever a module says: it takes an
 * input or a command only from a peer origin without the owner label that is none of the owners
 * (`KernelContext.lanes`).
 */

/** The module's id: `origin.adapter`, the start of `via`, and the `external` callout's `endpoint`. */
export const ENDPOINT = 'xm-hub';
/** The one client of this endpoint: the hub (`via: "xm-hub:hub"`, own sessions `xm-hub:hub:<id>`). */
export const CLIENT = 'hub';
/** `<endpoint>:<client>`: the origin's `via`, the input's `cause.peer` (its pair count, IN-8) and its routing record's binding. */
export const VIA = `${ENDPOINT}:${CLIENT}`;
/** The prefix of the sessions the hub's clients open (`session.create`). */
export const OWN_PREFIX = `${VIA}:`;

const OWNER_LABEL = 'owner';
const EXTERNAL_PRINCIPAL = /^external:[^\s]{1,128}$/;

/** The hub as a client, resolved. */
export interface HubPeer {
  /** From `token: "env:NAME"`. SECRET: never log it. */
  token: string;
  /** `external:xm-hub` unless configured (always `external:…`); labels always include `external`, never `owner`. */
  principal: Principal;
  /** Session patterns the hub's clients may read, and queue inputs into (their own sessions besides). */
  scopes: { read: string[]; input: string[] };
  /** The agent `session.create` opens sessions with (none: no session is created from the hub). */
  agent?: string;
}

/** A loopback address: `::1` or `127.x.x.x` (a name is not one, `localhost` aside, which the caller allows by name). */
export function isLoopback(host: string): boolean {
  if (host === '::1') return true;
  const v4 = /^(\d{1,3})\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.exec(host);
  return v4 !== null && v4[1] === '127';
}

/** `*` matches any run of characters; everything else is literal. */
export function globMatch(pattern: string, s: string): boolean {
  const re = new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 's');
  return re.test(s);
}

/** The settings' client part, resolved; errors name keys (`at`: where the settings are), never values. */
export function resolveHubPeer(
  at: string,
  e: { token: string; scopes: string[]; principal?: string; labels?: string[]; agent?: string },
  ctx: Pick<ModuleResolveContext, 'substitute' | 'valueAt' | 'fail'>,
): HubPeer {
  const fail = (msg: string): never => ctx.fail(msg);
  if (!e.token.startsWith('env:')) fail(`${at}.token must be "env:NAME" (a literal token does not belong in the config)`);
  const token = ctx.substitute(e.token, `${at}.token`) as string;
  if (token.length < 16 || /\s/.test(token)) fail(`${at}.token: the variable ${e.token.slice(4)} must hold at least 16 characters and no whitespace`);
  const scopes: HubPeer['scopes'] = { read: [], input: [] };
  e.scopes.forEach((x, i) => {
    const m = x === 'read' ? ['read', 'read', '*'] : /^(read|input):(\S+)$/.exec(x);
    if (!m) fail(`${at}.scopes[${i}]: ${JSON.stringify(x)} is not a scope of this endpoint (read, read:<session pattern>, input:<session pattern>)`);
    scopes[m![1] as 'read' | 'input'].push(m![2]!);
  });
  const owners = (ctx.valueAt('policy.owners') as string[] | undefined) ?? [];
  const agents = ctx.valueAt('agents') as Record<string, { mode?: string }> | undefined;
  const id = e.principal ?? `external:${ENDPOINT}`;
  if (!EXTERNAL_PRINCIPAL.test(id)) fail(`${at}.principal must be "external:<id>" (an external client is never a person, an agent or a host)`);
  if (owners.includes(id)) fail(`${at}.principal is an owner: an external client is never a person`);
  const labels = [...new Set(['external', ...(e.labels ?? [])])];
  if (labels.includes(OWNER_LABEL)) fail(`${at}.labels: an external client never carries the ${OWNER_LABEL} label`);
  if (e.agent !== undefined) {
    const a = agents?.[e.agent];
    if (!a) fail(`${at}.agent: no agent ${JSON.stringify(e.agent)} in agents`);
    if (a!.mode === 'task') fail(`${at}.agent: ${e.agent} is a task agent (its sessions are task runs)`);
  }
  return { token, principal: { id, labels }, scopes, ...(e.agent !== undefined ? { agent: e.agent } : {}) };
}

const MINUTE = 60_000;

/** Counts over the last minute. */
export class RateWindow {
  private hits: number[] = [];
  constructor(private readonly now: () => number = Date.now) {}
  /** Count one; refused (not counted) when `max` were counted in the last minute, with the wait. */
  take(max: number): { ok: true } | { ok: false; retryMs: number } {
    const t = this.now();
    this.hits = this.hits.filter((x) => t - x < MINUTE);
    if (this.hits.length >= max) return { ok: false, retryMs: MINUTE - (t - this.hits[0]!) };
    this.hits.push(t);
    return { ok: true };
  }
}

/** An action of the hub's clients refused, with what the client reads (`code` is the `res.error.code`). */
export class PeerRefusal extends Error {
  override name = 'PeerRefusal';
  constructor(
    readonly code: 'forbidden' | 'not_found' | 'denied' | 'invalid' | 'rate_limited' | 'stopping' | 'unavailable',
    message: string,
  ) {
    super(message);
  }
}

/**
 * The hub's clients as the daemon stamps them (ID-10): kind `peer` (an agent outside this daemon),
 * the provider's own principal, evidence `device_only` (a connection with its token), `via` and
 * `adapter` naming this endpoint.
 */
export function peerOrigin(c: Pick<HubPeer, 'principal'>): Origin {
  return { kind: 'peer', principal: { id: c.principal.id, labels: [...c.principal.labels] }, evidence: 'device_only', via: VIA, adapter: ENDPOINT };
}

/** Not a session anyone outside may read or write: a task run, a log of deliveries. */
const notASession = (key: string) => key.startsWith('run:') || key.startsWith('host:') || key.startsWith('external:');

/** The hub's clients may read the session: one of their own, or one the `read` scopes name. */
export function mayRead(c: HubPeer, key: string): boolean {
  if (notASession(key)) return false;
  return key.startsWith(OWN_PREFIX) || c.scopes.read.some((p) => globMatch(p, key));
}

/** The hub's clients may queue inputs into the session: one of their own, or one the `input` scopes name. */
export function mayInput(c: HubPeer, key: string): boolean {
  if (notASession(key)) return false;
  return key.startsWith(OWN_PREFIX) || c.scopes.input.some((p) => globMatch(p, key));
}

/** A new session of the hub's own (it has an agent). */
export function newOwnSession(c: HubPeer): { key: string; agent: string } {
  if (c.agent === undefined) throw new PeerRefusal('forbidden', 'the hub opens no sessions here (the provider has no agent)');
  return { key: `${OWN_PREFIX}${randomUUID()}`, agent: c.agent };
}

/**
 * The host that declared the `external` hook decides every write (`op: input`, `endpoint` this
 * module's id, `declared` the hub user the hub says asked, when it says); it being away, or failing,
 * denies. A host without the hook: the scopes decide.
 */
export async function hostAllows(k: KernelContext, c: HubPeer, a: { sessionKey: string; content: ContentBlock[]; id: string; declared?: string }): Promise<void> {
  const held = k.host.heldBy('external');
  if (held !== undefined) {
    k.log('warn', `host ${held} decides external writes and is not connected: input denied`);
    throw new PeerRefusal('denied', `denied: the host that decides external writes (${held}) is not connected; try again later`);
  }
  if (!k.host.answers('external')) return;
  let v;
  try {
    v = await k.host.external({ client: CLIENT, principal: c.principal.id, ...(a.declared !== undefined ? { declared: a.declared } : {}), op: 'input', sessionKey: a.sessionKey, content: a.content, id: a.id, endpoint: ENDPOINT });
  } catch (e) {
    k.log('warn', `host external callout for an input failed (${(e as Error).message}); denied`);
    throw new PeerRefusal('denied', 'denied: the host did not answer whether this is allowed; try again later');
  }
  if (v.verdict !== 'allow') throw new PeerRefusal('denied', `denied by the host${v.reason ? `: ${v.reason}` : ''}`);
}

/** What a client may say in one input: text up to `maxChars`, at least something. */
export function checkText(content: ContentBlock[], maxChars: number): void {
  const chars = content.reduce((n, b) => n + ('text' in b && typeof b.text === 'string' ? b.text.length : 0), 0);
  if (chars > maxChars) throw new PeerRefusal('invalid', `the input is ${chars} characters; the limit is ${maxChars}`);
  if (!content.some((b) => ('text' in b && typeof b.text === 'string' ? b.text.trim() !== '' : true))) throw new PeerRefusal('invalid', 'the input is empty');
}
