/**
 * What a retiring session's handoff file says (feature `session.retire.park`, INVARIANTS PL-14): whether work is
 * left. Read by the `aio` CLI where the session runs, since the daemon may run where the file is not, and sent with
 * `session.retire` as `handoffState`. The format is a workstream handoff file: front matter with `status`, then
 * sections `Landed`, `Left, in order`, `Waiting on the owner`, ….
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import type { RetireHandoffState, SessionRetireRequest } from './reach.js';
import type { SessionRetireAnswer } from './client.js';

/** A `status` that says nothing is left. */
const CLOSED_STATUS = new Set(['closed', 'done', 'finished', 'complete', 'completed']);
/** A section line that says the section is empty. */
const EMPTY_ITEM = /^(?:\(?\s*(?:none|nothing|n\/a|nil|empty|—|-)\s*\)?[.。]?|nothing (?:left|yet|here)[.。]?|无[。.]?|没有[。.]?)$/i;

/** One line, at most `max` characters. */
function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * The state of a handoff text: `open` when its front matter `status` is not closed (`open`, `blocked on owner`, …)
 * or a `Left…` or `Waiting on the owner` section has an item; `closed` when its status is closed and both are empty;
 * `unread` when it has neither a status nor those sections (not a handoff file).
 */
export function handoffStateOf(text: string): RetireHandoffState {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let status: string | undefined;
  let i = 0;
  if (lines[0]?.trim() === '---') {
    for (i = 1; i < lines.length && lines[i]!.trim() !== '---'; i++) {
      const m = /^status\s*:\s*(.+?)\s*$/i.exec(lines[i]!);
      if (m) status = m[1]!.replace(/^["']|["']$/g, '').replace(/\s+#.*$/, '').trim();
    }
    i += 1;
  }
  const left: string[] = [];
  const waiting: string[] = [];
  let into: string[] | undefined;
  let sections = 0;
  for (; i < lines.length; i++) {
    const l = lines[i]!;
    const h = /^#{1,6}\s+(.*)$/.exec(l);
    if (h) {
      const title = h[1]!.trim().toLowerCase();
      into = title.startsWith('left') ? left : title.startsWith('waiting on the owner') || title.startsWith('waiting on owner') ? waiting : undefined;
      if (into) sections += 1;
      continue;
    }
    if (!into) continue;
    // An item: a list entry, or a paragraph's first line.
    const item = /^\s{0,3}(?:[-*+]|\d+[.)])\s+(.*)$/.exec(l)?.[1] ?? (/^\S/.test(l) ? l : undefined);
    if (item === undefined) continue;
    const text = item.trim();
    if (!text || EMPTY_ITEM.test(text)) continue;
    if (into.length < 5) into.push(oneLine(text, 200));
  }
  const closedStatus = status !== undefined && CLOSED_STATUS.has(status.toLowerCase());
  const facts = {
    ...(status !== undefined ? { status: oneLine(status, 80) } : {}),
    ...(left.length ? { left } : {}),
    ...(waiting.length ? { waiting } : {}),
  };
  if (status === undefined && sections === 0) return { state: 'unread', why: 'not a handoff file: no front matter status and no Left or Waiting on the owner section' };
  if ((status !== undefined && !closedStatus) || left.length || waiting.length) return { state: 'open', ...facts };
  return { state: 'closed', ...facts };
}

/** Where `<repo>:` pointers are looked for: `AIO_HANDOFF_REPOS` (directories holding repositories, `:`-separated), else `~/repos`. */
function repoRoots(env: NodeJS.ProcessEnv): string[] {
  const v = env.AIO_HANDOFF_REPOS?.trim();
  return (v ? v.split(delimiter) : [join(homedir(), 'repos')]).filter(Boolean).map((d) => d.replace(/^~(?=$|\/)/, homedir()));
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function gitShow(dir: string, rev: string, path: string): string | undefined {
  try {
    return execFileSync('git', ['-C', dir, 'show', `${rev}:${path}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000, maxBuffer: 4 * 1024 * 1024 });
  } catch {
    return undefined;
  }
}

/**
 * Read the handoff a pointer names and say what it holds. Pointers: `<repo>:<path>[@<commit>]` (a repository under
 * `AIO_HANDOFF_REPOS` or `~/repos`; at the commit when it is there, else the file as it is now), or a file path
 * (absolute, `~/…`, or relative to `cwd`), with an optional `@<commit>` read from its repository. Never throws:
 * anything it cannot read is `unread` with why.
 */
function readPointer(pointer: string, opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): RetireHandoffState {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const at = /^(.*)@([0-9a-fA-F]{4,64})$/.exec(pointer.trim());
  const ref = at ? at[1]! : pointer.trim();
  const rev = at?.[2];
  const repoForm = /^([A-Za-z0-9._-]+):(?!\/\/)(.+)$/.exec(ref);
  let dir: string | undefined;
  let path: string;
  if (repoForm && !isAbsolute(ref)) {
    dir = repoRoots(env).map((r) => join(r, repoForm[1]!)).find(isDir);
    path = repoForm[2]!;
    if (!dir) return { state: 'unread', why: `no repository ${repoForm[1]} under ${repoRoots(env).join(', ')} (AIO_HANDOFF_REPOS)` };
  } else {
    const p = ref.replace(/^~(?=$|\/)/, homedir());
    path = isAbsolute(p) ? p : resolve(cwd, p);
  }
  let text: string | undefined;
  if (rev !== undefined) {
    const base = dir ?? (() => {
      try {
        return execFileSync('git', ['-C', join(path, '..'), 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 }).trim();
      } catch {
        return undefined;
      }
    })();
    if (base) text = gitShow(base, rev, dir ? path : path.slice(base.length + 1));
  }
  if (text === undefined) {
    const file = dir ? join(dir, path) : path;
    if (!existsSync(file) || !statSync(file).isFile()) return { state: 'unread', why: `${oneLine(pointer, 120)}: no such file${rev ? ` (nor at ${rev})` : ''}` };
    try {
      text = readFileSync(file, 'utf8');
    } catch (e) {
      return { state: 'unread', why: `${oneLine(pointer, 120)}: ${oneLine((e as Error).message, 60)}` };
    }
  }
  return handoffStateOf(text);
}

export function readHandoffState(pointer: string, opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): RetireHandoffState {
  try {
    const state = readPointer(pointer, opts);
    return state.why ? { ...state, why: oneLine(state.why, 200) } : state;
  } catch {
    return { state: 'unread', why: 'cannot read handoff file' };
  }
}

/**
 * `aio retire`'s `--done`, `--park`, `--waits-on`, and what its `--handoff` file says (PL-14), for `session.retire`:
 * the file is read here, where the session runs, since the daemon may run where it is not. Throws an `Error` whose
 * message says what is wrong with the options.
 */
export function retireParkFields(o: { done?: boolean; park?: string; waitsOn?: string; handoff?: string; cwd?: string; env?: NodeJS.ProcessEnv }): Pick<SessionRetireRequest, 'done' | 'park' | 'waitsOn' | 'handoffState'> {
  if (o.done === true && o.park !== undefined) throw new Error('--done (nothing left) or --park "<what it waits for>", not both');
  if (o.waitsOn !== undefined && o.waitsOn !== 'owner' && o.waitsOn !== 'event') throw new Error('--waits-on is owner or event');
  if (o.waitsOn !== undefined && o.park === undefined) throw new Error('--waits-on goes with --park "<what it waits for>"');
  if (o.park !== undefined && !o.park.trim()) throw new Error('--park must say what the work waits for');
  return {
    ...(o.done === true ? { done: true } : {}),
    ...(o.park !== undefined ? { park: o.park } : {}),
    ...(o.waitsOn !== undefined ? { waitsOn: o.waitsOn as 'owner' | 'event' } : {}),
    ...(o.handoff !== undefined ? { handoffState: readHandoffState(o.handoff, { ...(o.cwd !== undefined ? { cwd: o.cwd } : {}), ...(o.env !== undefined ? { env: o.env } : {}) }) } : {}),
  };
}

/** One line saying what `aio retire` did: retired (archived), parked (and on what it waits), or handing off. */
export function retireAnswerLine(r: SessionRetireAnswer): string {
  const to = r.handoff.to === 'owner' ? "the owner's inbox" : r.handoff.to;
  if (r.state === 'handing_off')
    return `handing off to ${to}: ${r.sessionKey} retires when it takes the handoff (within ${Math.round((r.timeoutMs ?? 0) / 1000)} s); otherwise the handoff goes to the owner's inbox and ${r.sessionKey} stays open`;
  if (r.state === 'parked') {
    const p = r.parked;
    const why = p?.because === 'handoff_open' ? ' (its handoff is open: work is left)' : p?.because === 'handoff_unread' ? ' (its handoff could not be read where it runs, and --done was not said)' : '';
    const waits = p ? `waits on ${p.waitsOn === 'event' ? 'an event' : 'the owner'}${p.what !== undefined ? `: ${p.what}` : ''}` : 'waits';
    const handed = r.handoff.delivery === 'delivered' ? `; handoff taken by ${r.handoff.to}` : '';
    const close = r.close ? `; agent ${r.close.state === 'closed' ? 'ended' : r.close.state}${r.close.message ? ` (${r.close.message})` : ''}` : '';
    return `parked ${r.sessionKey}${why}: not archived, ${waits}${p?.letterId !== undefined ? "; a letter is in the owner's inbox" : ''}${handed}; the owner's reply or the event resumes this conversation${close}. If nothing is left after all: close the handoff, then aio retire --done`;
  }
  const handed = r.handoff.delivery === 'none' ? 'nothing to hand off' : r.handoff.delivery === 'inbox' ? `handoff in ${to}` : `handoff taken by ${to}`;
  // A terminal agents-io did not open keeps its tab: only the agent there ends (decision 68).
  const close = r.close ? (r.close.tab === 'kept' ? `; agent ${r.close.state === 'closed' ? 'ended' : r.close.state}, its terminal stays` : `; tab ${r.close.state}`) + (r.close.message ? ` (${r.close.message})` : '') : '';
  return `retired ${r.sessionKey} (done): ${handed}; archived${close}`;
}
