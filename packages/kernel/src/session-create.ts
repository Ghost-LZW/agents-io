import { createHash } from 'node:crypto';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { KernelNamedModel, ModelEntry } from '@agents-io/protocol';

/*
 * Feature `session.create.place` and `models` (docs/design/session-placement §2.2, §2.3; HOSTS
 * §4.20; INVARIANTS PL-3, PL-5): the parts of a create that need nothing of the gateway. Model names
 * come from agents-io's own config only in this increment (presets, harness instances, `id:`); a
 * name is looked up per machine (a machine's own instances are `instance:<target>`), never across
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
  /**
   * Feature `session.pane`: it runs its harness's own terminal UI in a new herdr tab on its machine
   * (docs/design/session-placement §5), labelled so (its title, else its agent's name).
   */
  pane?: { label?: string };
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
  /** As listed and as a create takes it: `preset:<p>`, `instance:<i>`. */
  name: string;
  source: 'preset' | 'instance';
  /** The bare name (the preset's, the instance's / target's). */
  bare: string;
  kind: string;
  model?: string;
  effort?: string;
  description?: string;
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
      ready: boolean;
      why?: string;
    }
  | CreateRefusal;

/**
 * A model name on a machine (config source only): `id:<x>` passes `x` through; `preset:<p>` and
 * `instance:<i>` name one of `names`; a bare name is a preset, else an instance. Unknown:
 * `model_unknown` (`detail.sources`: the sources asked). A known name not ready there resolves
 * with `ready: false`; the caller refuses it `model_unavailable` after its other checks.
 */
export function resolveName(raw: string, machine: string, names: readonly ConfigName[]): ResolvedName {
  const sources = ['config'];
  const unknown = (what: string) => refusal('model_unknown', `no model ${what} on ${machine} (aio models --on ${machine} lists them)`, { model: raw, machine, sources });
  if (raw.startsWith('id:')) {
    const id = raw.slice(3);
    if (!id) return unknown(raw);
    return { ok: true, named: { name: id, source: 'id' }, model: id, ready: true };
  }
  let hit: ConfigName | undefined;
  if (raw.startsWith('preset:')) hit = names.find((n) => n.source === 'preset' && n.bare === raw.slice(7));
  else if (raw.startsWith('instance:')) hit = names.find((n) => n.source === 'instance' && n.bare === raw.slice(9));
  else hit = names.find((n) => n.source === 'preset' && n.bare === raw) ?? names.find((n) => n.source === 'instance' && n.bare === raw);
  if (!hit) return unknown(raw);
  return {
    ok: true,
    named: hit.source === 'preset' ? { name: hit.bare, source: 'preset', profile: hit.bare } : { name: hit.name, source: 'instance' },
    kind: hit.kind,
    ...(hit.source === 'preset' ? { preset: hit.bare } : { instance: hit.bare }),
    ready: hit.ready,
    ...(hit.why !== undefined ? { why: hit.why } : {}),
  };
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
      ...(n.model !== undefined ? { model: n.model } : {}),
      ...(n.effort !== undefined ? { effort: n.effort } : {}),
      ...(n.source === 'preset' ? { profile: n.bare } : {}),
      ...(n.description !== undefined ? { description: n.description } : {}),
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
