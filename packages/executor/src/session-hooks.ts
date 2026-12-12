import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { EXEC_AGENT_TOOLS_LIMITS, type ExecAgentTools, type ExecSessionHookHome, type HarnessModule, type SkillProfilePlan } from '@agents-io/protocol';
import { parseToml } from './toml.js';

/*
 * agents-io's own session hook in every harness home the executor finds (beside the aio skill and
 * herdr's integration, in the same homes and the providers' ones). The harness runs it when its
 * session starts or changes, and it writes which session the harness process runs into the
 * executor's state directory, where the observer reads it (`observe/hook-records.ts`): the harness's
 * own word, so a hand-started pane is linked to its conversation without a guess, and again after
 * `/new`, `/clear` or a resume.
 *
 *   - Claude Code: `settings.json` `hooks.SessionStart` (startup, resume, clear, compact).
 *   - Codex: `hooks.json` `hooks.SessionStart` (startup, resume, clear and `/new`, compact, fork), and
 *     its trust in `config.toml` (`[hooks.state."<hooks.json>:session_start:<group>:<handler>"]
 *     trusted_hash`, the hash Codex computes): Codex runs no user hook it has not been told to trust.
 *   - agy: the `hooks.json` agy reads (`~/.gemini/config/hooks.json`, beside its data directory
 *     `~/.gemini/antigravity-cli`), a group `agents-io` with `PreInvocation` (before every model call,
 *     naming the conversation).
 *
 * The hook is one small POSIX sh script (`aio-session-hook.sh`, no runtime of ours started per
 * call); it records its process ancestry (`ps`), since a harness runs hooks as its own children (a
 * Codex TUI on a shared app-server excepted: there the server runs them, and the observer reads the
 * record as the server's). Every entry is ours by its command (it names the script), so a later
 * start replaces only ours, and other tools' hooks keep their place.
 */

export type SessionHookKind = 'claude-code' | 'codex' | 'agy';
const SESSION_HOOK_KINDS: readonly string[] = ['claude-code', 'codex', 'agy'] satisfies SessionHookKind[];
/** A hook this executor writes (`SkillDirSpec.sessionHook` names it); another is left out. */
const isSessionHookKind = (k: string | undefined): k is SessionHookKind => k !== undefined && SESSION_HOOK_KINDS.includes(k);

/** The script's name: also what marks an entry in a harness's hooks as ours. */
export const SESSION_HOOK_SCRIPT = 'aio-session-hook.sh';
/** The group agy's `hooks.json` keeps our entry under. */
export const AGY_HOOKS_GROUP = 'agents-io';
/** Seconds a harness lets the hook run (it takes a few ms). */
const HOOK_TIMEOUT_SEC = 10;
const AGY_HOOK_TIMEOUT_SEC = 5;

/** Where the script and its records live in the executor's state directory. */
export const sessionHooksDir = (stateDir: string): string => join(resolve(stateDir), 'session-hooks');
export const sessionHookRecordsDir = (stateDir: string): string => join(sessionHooksDir(stateDir), 'records');

/**
 * The hook. `$1`: the harness (`claude-code`, `codex`, `agy`), `$2`: agy's event. Reads the harness's
 * hook input (at most 64 KiB kept, the rest drained), takes the session id, `source` and event name
 * only (never a prompt or a path), and writes `records/<harness>.<session>.json` atomically:
 * `{"v":1,"harness","event","source","session","pids":[parent, its parent, …],"at"}`.
 */
export const SESSION_HOOK_TEXT = String.raw`#!/bin/sh
# agents-io session hook: written by the agents-io executor at each start (edits are overwritten).
# Claude Code and Codex run it at SessionStart (startup, resume, clear and /new, compact), agy before
# each model call (PreInvocation). It writes which session the harness runs, and the processes it runs
# under, into records/ beside it, for the executor's observer. It prints nothing for Claude Code and
# Codex (their SessionStart output would join the conversation) and {} for agy, and never fails.
harness="$1"
event="$2"
src=
if [ "$harness" = agy ]; then printf '{}\n'; fi
input=$( (head -c 65536 2>/dev/null; cat >/dev/null 2>&1) | tr -d '\r\n')
field() {
  printf '%s' "$input" | sed -n 's/.*"'"$1"'"[[:space:]]*:[[:space:]]*"\([^"\\]*\)".*/\1/p' | head -n 1
}
case "$harness" in
  agy) sid=$(field conversationId) ;;
  claude-code|codex) sid=$(field session_id); src=$(field source); event=$(field hook_event_name) ;;
  *) exit 0 ;;
esac
case "$sid" in ''|-*|*[!0-9A-Za-z-]*) exit 0 ;; esac
[ "$(printf '%s' "$sid" | wc -c)" -le 128 ] || exit 0
case "$src" in *[!a-z_]*) src= ;; esac
case "$event" in *[!A-Za-z]*) event= ;; esac
chain=$(ps -A -o pid= -o ppid= 2>/dev/null | awk -v me="$$" '{ parent[$1] = $2 } END { p = me; out = ""; for (i = 0; i < 24; i++) { if (!(p in parent)) break; p = parent[p]; if (p + 0 <= 1) break; out = out (i ? "," : "") p } print out }')
case "$chain" in ''|*[!0-9,]*) chain=$PPID ;; esac
dir=$(dirname -- "$0")/records
mkdir -p "$dir" 2>/dev/null
tmp="$dir/.$$.tmp"
if printf '{"v":1,"harness":"%s","event":"%s","source":"%s","session":"%s","pids":[%s],"at":%s}\n' "$harness" "$event" "$src" "$sid" "$chain" "$(date +%s)" >"$tmp" 2>/dev/null; then
  mv -f "$tmp" "$dir/$harness.$sid.json" 2>/dev/null
fi
rm -f "$tmp" 2>/dev/null
exit 0
`;

/** `'…'` for sh. */
const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The command a harness runs: `/bin/sh '<script>' <harness> [event]`, guarded so that a script gone
 * (a state directory removed, an executor uninstalled) never fails the harness: nothing then for
 * Claude Code and Codex, `{}` for agy. Plain `[ … ] && … || …`, which every shell a harness may use reads.
 */
export function sessionHookCommand(script: string, kind: SessionHookKind): string {
  const q = shq(script);
  return kind === 'agy' ? `[ -f ${q} ] && /bin/sh ${q} agy PreInvocation || echo '{}'` : `[ ! -f ${q} ] || /bin/sh ${q} ${kind}`;
}

const isOurs = (cmd: unknown): boolean => typeof cmd === 'string' && cmd.includes(SESSION_HOOK_SCRIPT);

/** One harness home the hook should be in. */
export interface SessionHookHome {
  /** The harness kind or flavor (`claude-code`, `codex`, `agy`). */
  harness: string;
  hook: SessionHookKind;
  configDir: string;
}

/** The homes of the skill's plan that get the hook: every one the skill goes in, of a harness with one. */
export function sessionHookHomesOfPlans(plans: readonly SkillProfilePlan[]): SessionHookHome[] {
  const out: SessionHookHome[] = [];
  for (const p of plans) if (p.install && isSessionHookKind(p.sessionHook)) out.push({ harness: p.harness, hook: p.sessionHook, configDir: p.configDir });
  return out;
}

/** The homes the machine's providers name (`FoundProvider.homeAbs` by kind), of a harness with a hook. */
export function sessionHookHomesOfProviders(found: readonly { kind: string; homeAbs: string }[], modules: readonly Pick<HarnessModule, 'kind' | 'defaults'>[]): SessionHookHome[] {
  const out: SessionHookHome[] = [];
  for (const f of found) {
    for (const mod of modules) {
      const hook = (mod.defaults?.skillDirs ?? []).find((s) => (s.flavor ?? mod.kind) === f.kind && isSessionHookKind(s.sessionHook))?.sessionHook;
      if (isSessionHookKind(hook)) out.push({ harness: f.kind, hook, configDir: f.homeAbs });
    }
  }
  return out;
}

/**
 * The file the hook goes in for a home: Claude Code's `settings.json`, Codex's `hooks.json`, and for
 * agy the `hooks.json` of its config directory: the home itself when it is one (`~/.gemini/config`,
 * the skill's), else the `config` beside a data directory (`~/.gemini/antigravity-cli`, a provider's).
 */
export function sessionHookFile(h: Pick<SessionHookHome, 'hook' | 'configDir'>): string {
  if (h.hook === 'claude-code') return join(h.configDir, 'settings.json');
  if (h.hook === 'codex') return join(h.configDir, 'hooks.json');
  return basename(h.configDir) === 'config' ? join(h.configDir, 'hooks.json') : join(dirname(h.configDir), 'config', 'hooks.json');
}

/** The file to read and write for `path`: a link's target; a link that does not resolve (a volume not mounted) is left alone (thrown). */
function targetOf(path: string): string {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return path;
  }
  if (!st.isSymbolicLink()) return path;
  try {
    return realpathSync(path);
  } catch {
    throw new Error(`${basename(path)} is a link that does not resolve: left alone`);
  }
}

function realpathSafe(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The file's own indent unit (its first indented line), two spaces when it has none. */
function indentOf(text: string): string {
  for (const line of text.split('\n')) {
    const t = line.trimStart();
    if (t && t.length < line.length) return line.slice(0, line.length - t.length);
  }
  return '  ';
}

/**
 * Write `text` to `path` (a link's target) through a temporary file in its directory, keeping its
 * mode; `before`, the file as it was, is kept beside it first (`<file>.aio-bak`).
 */
function writeAtomic(path: string, text: string, fallbackMode = 0o600, before?: string): void {
  let mode = fallbackMode;
  try {
    mode = statSync(path).mode & 0o777;
  } catch {}
  if (before) writeFileSync(`${path}.aio-bak`, before, { mode });
  const tmp = join(dirname(path), `.${basename(path)}.aio-${process.pid}.tmp`);
  try {
    writeFileSync(tmp, text, { mode });
    chmodSync(tmp, mode);
    renameSync(tmp, path);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
}

/**
 * Read a JSON settings file (a missing one is `{}`), let `edit` change its top-level object, and
 * write it back when `edit` says it changed something, in the file's own indent. A file that is not
 * a JSON object is left alone (thrown). Returns whether it was written.
 */
function editJson(path: string, edit: (top: Record<string, unknown>) => boolean): boolean {
  const real = targetOf(path);
  const text = existsSync(real) ? readFileSync(real, 'utf8') : '';
  let top: unknown = {};
  if (text.trim()) {
    try {
      top = JSON.parse(text);
    } catch {
      throw new Error(`${basename(path)} is not JSON: left alone`);
    }
  }
  if (!isObj(top)) throw new Error(`${basename(path)} is not a JSON object: left alone`);
  if (!edit(top)) return false;
  mkdirSync(dirname(real), { recursive: true });
  writeAtomic(real, JSON.stringify(top, null, indentOf(text)) + (text === '' || text.endsWith('\n') ? '\n' : ''), 0o600, text);
  return true;
}

/**
 * Our hook in `hooks.SessionStart` (Claude Code's and Codex's shape), once: where it stands (replaced
 * in its place when its command changed: Codex keys trust by position, so nothing else moves), else a
 * group of ours appended. Returns where our handler is (`group`, `handler`).
 */
function placeSessionStart(top: Record<string, unknown>, command: string): { changed: boolean; group: number; handler: number } {
  if (top.hooks !== undefined && !isObj(top.hooks)) throw new Error('"hooks" is not an object: left alone');
  const hooks = (top.hooks as Record<string, unknown> | undefined) ?? {};
  const list = hooks.SessionStart ?? [];
  if (!Array.isArray(list)) throw new Error('"hooks.SessionStart" is not a list: left alone');
  const entry = { type: 'command', command, timeout: HOOK_TIMEOUT_SEC };
  for (let g = 0; g < list.length; g++) {
    const grp = list[g];
    if (!isObj(grp) || !Array.isArray(grp.hooks)) continue;
    const h = grp.hooks.findIndex((x) => isObj(x) && isOurs(x.command));
    if (h < 0) continue;
    if (JSON.stringify(grp.hooks[h]) === JSON.stringify(entry)) return { changed: false, group: g, handler: h };
    grp.hooks[h] = entry;
    return { changed: true, group: g, handler: h };
  }
  hooks.SessionStart = [...list, { hooks: [entry] }];
  top.hooks = hooks;
  return { changed: true, group: list.length, handler: 0 };
}

/** JSON with every object's keys sorted (Codex's own form of a hook's identity; also to compare two readings of a file). */
const stable = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(stable).join(',')}]` : isObj(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}` : JSON.stringify(v);

/** The timeout Codex gives a command hook that names none (seconds). */
const CODEX_DEFAULT_TIMEOUT_SEC = 600;
/** The fields of a command handler Codex's trust identity is known to hold; a handler with another is never trusted from here. */
const CODEX_HANDLER_FIELDS = new Set(['type', 'command', 'timeout', 'async', 'statusMessage']);

/** `SessionStart` → `session_start`: the event as Codex names it in a trust key and identity. */
export const codexEventName = (event: string): string => event.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

/**
 * Codex's trust hash of one command handler (its `version_for_toml`: sha256 of the sorted JSON of
 * `{event_name, matcher?, hooks: [the normalized handler]}`, `async` false and `timeout` 600 when not
 * given), as codex-cli 0.175 to 0.177 write it on "Trust all". Undefined for a handler this does not
 * know how Codex reads (not a command, another field): such a hook is never trusted from here.
 */
export function codexHandlerTrustHash(event: string, handler: unknown, matcher?: unknown): string | undefined {
  if (!isObj(handler) || handler.type !== 'command' || typeof handler.command !== 'string') return undefined;
  if (Object.keys(handler).some((k) => !CODEX_HANDLER_FIELDS.has(k))) return undefined;
  if (handler.timeout !== undefined && !(typeof handler.timeout === 'number' && Number.isInteger(handler.timeout) && handler.timeout >= 0)) return undefined;
  if (handler.async !== undefined && typeof handler.async !== 'boolean') return undefined;
  if (handler.statusMessage !== undefined && typeof handler.statusMessage !== 'string') return undefined;
  if (matcher !== undefined && typeof matcher !== 'string') return undefined;
  const h = {
    async: handler.async ?? false,
    command: handler.command,
    ...(handler.statusMessage !== undefined ? { statusMessage: handler.statusMessage } : {}),
    timeout: handler.timeout ?? CODEX_DEFAULT_TIMEOUT_SEC,
    type: 'command',
  };
  const identity = stable({ event_name: codexEventName(event), hooks: [h], ...(matcher !== undefined ? { matcher } : {}) });
  return `sha256:${createHash('sha256').update(identity).digest('hex')}`;
}

/** Codex's trust hash of one command hook of SessionStart (`codexHandlerTrustHash`). */
export function codexHookTrustHash(command: string, timeoutSec = HOOK_TIMEOUT_SEC): string {
  return codexHandlerTrustHash('SessionStart', { type: 'command', command, timeout: timeoutSec })!;
}

const tomlKey = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * Codex's trust of hooks in `config.toml`: `[hooks.state."<key>"] trusted_hash = "<hash>"` for each
 * key (one hash for all, or a hash per key). The table is replaced in place, or added at the end; the
 * file is read before and after, and written only when everything else in it reads the same. Returns
 * whether it was written.
 */
export function trustCodexHook(configToml: string, keys: readonly string[], hash: string): boolean;
export function trustCodexHook(configToml: string, entries: ReadonlyMap<string, string>): boolean;
export function trustCodexHook(configToml: string, keysOrEntries: readonly string[] | ReadonlyMap<string, string>, oneHash?: string): boolean {
  const want = keysOrEntries instanceof Map ? new Map(keysOrEntries) : new Map((keysOrEntries as readonly string[]).map((k) => [k, oneHash!] as const));
  const keys = [...want.keys()];
  const real = targetOf(configToml);
  const before = existsSync(real) ? readFileSync(real, 'utf8') : '';
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(before);
  } catch (e) {
    throw new Error(`config.toml does not read: left alone (${e instanceof Error ? e.message : String(e)})`);
  }
  const stateOf = (t: Record<string, unknown>) => (isObj(t.hooks) && isObj(t.hooks.state) ? t.hooks.state : {});
  const trusted = (t: Record<string, unknown>, k: string) => {
    const e = stateOf(t)[k];
    return isObj(e) && e.trusted_hash === want.get(k);
  };
  const todo = keys.filter((k) => !trusted(parsed, k));
  if (!todo.length) return false;
  // Only the plain table form is edited: `hooks` or `hooks.state` written as a value (inline or dotted), or our key written
  // another way, would make an added table a redefinition Codex refuses: left alone.
  let table = '';
  for (const raw of before.split('\n')) {
    const l = raw.replace(/\r$/, '').trim();
    if (l.startsWith('[')) {
      table = l.replace(/\s*#.*$/, '');
      continue;
    }
    if ((table === '' && /^"?hooks"?\s*[.=]/.test(l)) || (table === '[hooks]' && /^"?state"?\s*[.=]/.test(l)) || (table === '[hooks.state]' && l !== '' && !l.startsWith('#')))
      throw new Error('config.toml keeps hooks.state in a form this does not edit: left alone');
  }
  for (const k of todo) {
    if (k in stateOf(parsed) && !before.split('\n').some((l) => l.trim() === `[hooks.state.${tomlKey(k)}]`)) throw new Error('config.toml names the hook\'s trust in a form this does not edit: left alone');
  }
  let text = before;
  for (const k of todo) {
    const hash = want.get(k)!;
    if (!/^sha256:[0-9a-f]{64}$/.test(hash)) throw new Error('not a trust hash: left alone');
    const header = `[hooks.state.${tomlKey(k)}]`;
    const lines = text.split('\n');
    const at = lines.findIndex((l) => l.trim() === header);
    if (at < 0) {
      text = `${text}${text === '' || text.endsWith('\n') ? '' : '\n'}${text.trim() ? '\n' : ''}${header}\ntrusted_hash = "${hash}"\n`;
      continue;
    }
    let end = at + 1;
    while (end < lines.length && !/^\s*\[/.test(lines[end]!)) end++;
    const own = lines.slice(at + 1, end).findIndex((l) => /^\s*trusted_hash\s*=/.test(l));
    if (own >= 0) lines[at + 1 + own] = `trusted_hash = "${hash}"`;
    else lines.splice(at + 1, 0, `trusted_hash = "${hash}"`);
    text = lines.join('\n');
  }
  let after: Record<string, unknown>;
  try {
    after = parseToml(text);
  } catch {
    throw new Error('config.toml would not read with the trust added: left alone');
  }
  const strip = (t: Record<string, unknown>) => {
    const c = JSON.parse(JSON.stringify(t)) as Record<string, unknown>;
    const st = stateOf(c);
    for (const k of keys) delete st[k];
    if (isObj(c.hooks)) {
      if (isObj(c.hooks.state) && !Object.keys(c.hooks.state).length) delete c.hooks.state;
      if (!Object.keys(c.hooks).length) delete c.hooks;
    }
    return stable(c);
  };
  if (!keys.every((k) => trusted(after, k)) || strip(after) !== strip(parsed)) throw new Error('config.toml would change otherwise with the trust added: left alone');
  mkdirSync(dirname(real), { recursive: true });
  writeAtomic(real, text, 0o600, before);
  return true;
}

/** The keys Codex may name a handler's trust by: its home as given (the default home) and canonical (`CODEX_HOME`). */
function codexTrustKeys(configDir: string, event: string, group: number, handler: number): string[] {
  return [...new Set([resolve(configDir), realpathSafe(configDir)])].map((d) => `${join(d, 'hooks.json')}:${codexEventName(event)}:${group}:${handler}`);
}

/**
 * Codex's trust recorded for the hooks of a Codex home `pick` names by their command (agents-io's own,
 * herdr's that agents-io installs), each at the place it stands now in `hooks.json`, with the hash of
 * the handler as written: so a hook another install moved or changed is trusted again, and no other
 * hook is (`pick` sees only the command). `hooks.json` is only read. True when `config.toml` was written;
 * throws with a reason a person can act on.
 */
export function trustCodexHooksOf(configDir: string, pick: (command: string) => boolean): boolean {
  const file = targetOf(join(configDir, 'hooks.json'));
  if (!existsSync(file)) return false;
  let top: unknown;
  try {
    top = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error('hooks.json is not JSON: its hooks left untrusted');
  }
  const events = isObj(top) && isObj(top.hooks) ? top.hooks : {};
  const want = new Map<string, string>();
  for (const [event, groups] of Object.entries(events)) {
    if (!Array.isArray(groups)) continue;
    groups.forEach((grp, g) => {
      if (!isObj(grp) || !Array.isArray(grp.hooks)) return;
      grp.hooks.forEach((handler, i) => {
        if (!isObj(handler) || typeof handler.command !== 'string' || !pick(handler.command)) return;
        const hash = codexHandlerTrustHash(event, handler, grp.matcher);
        if (hash) for (const k of codexTrustKeys(configDir, event, g, i)) want.set(k, hash);
      });
    });
  }
  return want.size > 0 && trustCodexHook(join(configDir, 'config.toml'), want);
}


/** Install the hook in one home; true when a file changed. Throws with a reason a person can act on. */
export function installSessionHook(h: SessionHookHome, script: string): boolean {
  const command = sessionHookCommand(script, h.hook);
  const file = sessionHookFile(h);
  if (h.hook === 'agy') {
    return editJson(file, (top) => {
      const want = { PreInvocation: [{ command, timeout: AGY_HOOK_TIMEOUT_SEC, type: 'command' }] };
      if (JSON.stringify(top[AGY_HOOKS_GROUP]) === JSON.stringify(want)) return false;
      top[AGY_HOOKS_GROUP] = want;
      return true;
    });
  }
  let trusted = false;
  const changed = editJson(file, (top) => {
    const r = placeSessionStart(top, command);
    if (h.hook === 'codex') {
      // Trusted first: a hook Codex does not trust is never left in its hooks.json (it would ask about it at each start).
      // Codex names the hooks file by its home as given when it is the default, canonical when CODEX_HOME names it.
      const keys = codexTrustKeys(h.configDir, 'SessionStart', r.group, r.handler);
      trusted = trustCodexHook(join(h.configDir, 'config.toml'), keys, codexHookTrustHash(command));
    }
    return r.changed;
  });
  return changed || trusted;
}

/** The script written (when it differs) into the state directory; its path. */
export function writeSessionHookScript(stateDir: string): string {
  const dir = sessionHooksDir(stateDir);
  mkdirSync(join(dir, 'records'), { recursive: true, mode: 0o700 });
  const path = join(dir, SESSION_HOOK_SCRIPT);
  let had = '';
  try {
    had = readFileSync(path, 'utf8');
  } catch {}
  if (had !== SESSION_HOOK_TEXT) writeAtomic(path, SESSION_HOOK_TEXT, 0o755);
  chmodSync(path, 0o755);
  return path;
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * The session hook kept in every harness home the executor finds. One per executor: the start
 * (`keepAgentTools`) and the providers' homes (`ProviderService.onHomes`) both ask it; a hooks file
 * already current or written in this run is not asked again.
 */
export class SessionHooks {
  private readonly results = new Map<string, ExecSessionHookHome>();
  private script: string | undefined;
  private scriptNote: string | undefined;
  private readonly uid: number | undefined;

  constructor(private readonly o: { stateDir: string; uid?: number }) {
    this.uid = o.uid ?? process.getuid?.();
  }

  /** Where the hook writes what it saw (the observer reads it there). */
  get recordsDir(): string {
    return sessionHookRecordsDir(this.o.stateDir);
  }

  /** Install where not current; never throws (a failure is in the report). The homes newly decided. */
  ensure(homes: readonly SessionHookHome[]): ExecSessionHookHome[] {
    if (!this.script) {
      try {
        this.script = writeSessionHookScript(this.o.stateDir);
        this.scriptNote = undefined;
      } catch (e) {
        this.scriptNote = `the hook script could not be written: ${e instanceof Error ? e.message : String(e)}`;
        return [];
      }
    }
    const decided: ExecSessionHookHome[] = [];
    const L = EXEC_AGENT_TOOLS_LIMITS;
    for (const h of homes) {
      if (!existsSync(h.configDir)) continue;
      const file = sessionHookFile(h);
      const key = `${h.hook}\0${realpathSafe(file)}`;
      const had = this.results.get(key);
      if (had && had.state !== 'failed') continue;
      const said = (state: ExecSessionHookHome['state'], note?: string): ExecSessionHookHome => ({
        harness: cut(h.harness, 64),
        configDir: cut(h.configDir, L.pathChars),
        file: cut(file, L.pathChars),
        state,
        ...(note ? { note: cut(note, L.textChars) } : {}),
      });
      let r: ExecSessionHookHome;
      try {
        const st = statSync(realpathSafe(h.configDir));
        if (this.uid !== undefined && st.uid !== this.uid) r = said('not_applicable', `owned by uid ${st.uid}, not this user`);
        else r = installSessionHook(h, this.script) ? said('installed') : said('current');
      } catch (e) {
        r = said('failed', e instanceof Error ? e.message : String(e));
      }
      this.results.set(key, r);
      decided.push(r);
    }
    return decided;
  }

  /** The report (`agentTools.sessionHooks`); undefined before the first `ensure`. */
  report(): ExecAgentTools['sessionHooks'] | undefined {
    if (!this.script && !this.scriptNote) return undefined;
    const L = EXEC_AGENT_TOOLS_LIMITS;
    return {
      ...(this.script ? { script: cut(this.script, L.pathChars) } : { note: cut(this.scriptNote!, L.textChars) }),
      homes: [...this.results.values()].slice(0, L.maxProfiles),
    };
  }
}
