/*
 * Which transcript belongs to which terminal agent (docs/design/observe-only §3.3, OV-2). Pure: the
 * process list and the file questions come in, the bindings go out; the claim table is the state.
 *
 * Each round, in order:
 *   1. explicit ids first, for everyone: an id a live process holds (the Claude registry, checked
 *      against the process list by discovery) is final and reserved by id; its file is claimed for
 *      its owner before anything else; a missing file leaves it unbound ("starting"), never guessed;
 *      when two live processes hold one id, the one started first has it; a live registry file
 *      without a usable id is final too: unbound, never guessed;
 *   2. sticky: an owner without an explicit id keeps a bound path that still exists, until a newer
 *      conversation there could be its next one (not one born with another agent of that kind there);
 *   3. a candidate, only without any explicit id, among the unclaimed transcripts of that kind in
 *      the process's cwd born since it started and written since: when no other live process of that
 *      kind there lacks an explicit id, the one written last (as rule 2 follows a newer one); else
 *      exactly one fits, and exactly one process of that kind there started in
 *      [file birth - 5 s, file birth] without a bound file;
 *   4. otherwise unbound, with a one-line note (and, when several fit, the choices: id and last write).
 * Claims are exclusive; `claim` retires every other path its owner held, and a retired path (`""`)
 * is never claimed by a guess again (an explicit id may still take it). The table outlives the
 * executor (`state` / `restore`, saved by discovery): after a restart a live process keeps what it
 * had, and a conversation another process had is not a candidate again.
 */

import { NATIVE_KINDS, nativeKind, type NativeKind } from './native-kind.js';

export type ObservedKind = 'claude-code' | 'codex' | 'agy' | NativeKind;

/** One process discovery lists this round. `owner` is stable while the process lives (`pid:<pid>:<start>`). */
export interface BindProc {
  owner: string;
  kind: ObservedKind;
  /** Process start, epoch seconds. */
  startSec: number;
  /** Its working directory (and its realpath), when known. */
  cwd?: string;
  cwdReal?: string;
  /** The session id a live, start-checked registry file names: explicit (rule 1). */
  explicitId?: string;
  /** A session id from argv (`--resume X`): only a hint (rule 5), never a binding of its own. */
  argvId?: string;
  /** It runs under an agents-io process (`aio`, `aio-exec`): never listed (§3.5). */
  agentsIo?: boolean;
  /** Someone else's: a registry `entrypoint` other than `cli`, a `kind` other than `interactive` (§3.5). */
  notOurs?: string;
  /** Not listed for another reason (its cwd is outside `cwdRoots`); its explicit id stays reserved. */
  unlisted?: string;
  /** A live registry file that names no usable session id: unbound with this note, never guessed (OV-2). */
  blocked?: string;
  /** True when the process's evidence source transiently failed (e.g. herdr did not answer or open-file lookup timed out). */
  evidenceUnavailable?: boolean;
  /** What discovery could not find, said when it stays unbound ("no registry file: …"). */
  note?: string;
}

/** A terminal UI agents-io started in a herdr tab: `kind:nativeId` and the pid it runs as (the tab's shell's, kept by `exec`). */
export interface LaunchedPane {
  id: string;
  pid?: number;
  startSec?: number;
}

export interface BindCandidate {
  /** Realpath. */
  path: string;
  nativeId: string;
  /** File birth and last write, epoch seconds. */
  birthSec: number;
  mtimeSec: number;
  /** No user or assistant line yet. */
  empty?: boolean;
  /** A side chain (`isSidechain`). */
  sidechain?: boolean;
  /** Written by a non-`cli` entrypoint (an SDK run). */
  notOurs?: boolean;
}

export interface BindFiles {
  /** The realpath of the transcript of `id` for this process, or undefined when there is none (yet). */
  find(p: BindProc, id: string): string | undefined;
  exists(path: string): boolean;
  /** The transcripts of the process's kind in its cwd's transcript folder (rule 3); only asked without an explicit id. */
  candidates(p: BindProc): BindCandidate[];
}

export type Binding =
  | { owner: string; listed: false; reason: string }
  | { owner: string; listed: true; bound: true; kind: ObservedKind; nativeId: string; path: string }
  | { owner: string; listed: true; bound: false; kind: ObservedKind; nativeId?: string; note: string; candidates?: BindChoice[] };

/** A conversation an unbound process could be in, for a person to choose (rule 4): its id and last write (epoch ms). */
export interface BindChoice {
  nativeId: string;
  lastAt: number;
}

/** At most this many choices are offered. */
export const CHOICES_MAX = 8;

/**
 * What a binder keeps across executor restarts (`Binder.state` / `restore`): owners are
 * `pid:<pid>:<start>`, the same process after a restart, so a live process keeps its binding and a
 * path retired before (`""`) stays nobody's; the first round drops what belongs to gone processes.
 */
export interface BinderState {
  v: 1;
  claims: [string, string][];
  bound: [string, { kind: ObservedKind; nativeId: string; path: string; explicit: boolean }][];
  hadBound: string[];
  hadExplicit: string[];
  hadCleared: string[];
}

/** The most retired paths a saved state keeps (the latest ones); claims of live owners are always kept. */
export const MAX_RETIRED = 4096;
const KINDS = new Set<string>(['claude-code', 'codex', 'agy', ...NATIVE_KINDS]);
const strs = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : undefined);

const key = (kind: ObservedKind, id: string) => `${kind}:${id}`;
const sameCwd = (q: BindProc, p: BindProc) => q.cwd === p.cwd || (q.cwdReal !== undefined && q.cwdReal === p.cwdReal);
/** The pid of an owner (`pid:<pid>:<start>`). */
const pidOf = (owner: string) => Number(owner.split(':')[1]);
/** How close a process start and the birth of the conversation it began must be (seconds). */
export const WINDOW_SEC = 5;

export class Binder {
  /** realpath → owner, or `""`: retired (taken once, owned by nobody now). */
  readonly claims = new Map<string, string>();
  readonly bound = new Map<string, { kind: ObservedKind; nativeId: string; path: string; explicit: boolean }>();
  /** Owners that have been bound at least once while live (`explicit` vs initial `guess`). */
  readonly hadBound = new Set<string>();
  private readonly hadExplicit = new Set<string>();
  private readonly hadCleared = new Set<string>();
  /** `kind:nativeId` → the owner holding it explicitly, this round. */
  readonly explicit = new Map<string, string>();

  /**
   * One round over the processes listed now. `excluded`: `kind:nativeId` of sessions agents-io runs
   * through another path (the executor's own driven bindings; the host's `exclude` later).
   * `launched`: terminal UIs agents-io started in a herdr tab (its pane bindings,
   * docs/design/session-placement §5.2 step 4), by `kind:nativeId` and the pid they run as: that
   * process is not listed while its explicit id (registry, session hook) is the launched one or it has
   * none yet (a startup screen: only its argv `--session-id` names it); once it is another (a `/clear`,
   * a `/resume`) it is listed as any process is (decision 68). Their ids are excluded like `excluded`
   * otherwise (never a candidate; another process holding one by hand, `--resume`, is the person's).
   */
  round(procs: readonly BindProc[], files: BindFiles, excluded: Iterable<string> = [], launched: Iterable<LaunchedPane> = []): Map<string, Binding> {
    const out = new Map<string, Binding>();
    const live = new Set(procs.map((p) => p.owner));
    // Gone owners: their paths are retired, their bindings dropped.
    for (const owner of [...this.bound.keys()]) if (!live.has(owner)) this.drop(owner);
    for (const owner of [...this.hadBound]) {
      if (!live.has(owner)) {
        this.hadBound.delete(owner);
        this.hadExplicit.delete(owner);
        this.hadCleared.delete(owner);
      }
    }
    for (const [path, owner] of this.claims) if (owner && !live.has(owner)) this.claims.set(path, '');

    // Excluded first, before any claim is taken this round.
    const excl = new Set(excluded);
    const hidden = new Set<string>();
    for (const p of procs) {
      if (p.agentsIo) (hidden.add(p.owner), out.set(p.owner, { owner: p.owner, listed: false, reason: 'agents-io runs it' }));
      else if (p.notOurs) (hidden.add(p.owner), out.set(p.owner, { owner: p.owner, listed: false, reason: p.notOurs }));
      else if (p.unlisted) (hidden.add(p.owner), out.set(p.owner, { owner: p.owner, listed: false, reason: p.unlisted }));
    }
    const mine = [...launched];
    for (const p of procs) {
      if (hidden.has(p.owner)) continue;
      const pid = pidOf(p.owner);
      const ids = [p.argvId, p.explicitId].filter((i): i is string => i !== undefined).map((i) => key(p.kind, i));
      // Hidden while it holds the launched conversation, or none explicitly yet (a startup screen, argv
      // only); once its explicit id is another (a `/clear`, a `/resume`), it is listed as any terminal is
      // (decision 68): its binding ended, the new conversation is followed like a hand-opened one.
      const holds = (l: LaunchedPane) => p.explicitId === undefined || l.id === '' || key(p.kind, p.explicitId) === l.id;
      if (!mine.some((l) => l.pid === pid && ((l.startSec !== undefined && Math.abs(l.startSec - p.startSec) <= 1) || (l.id !== '' && ids.includes(l.id))) && holds(l))) continue;
      hidden.add(p.owner);
      out.set(p.owner, { owner: p.owner, listed: false, reason: 'agents-io started it in a pane' });
    }
    for (const l of mine) if (l.id) excl.add(l.id);
    for (const p of procs) {
      if (hidden.has(p.owner) || p.explicitId === undefined || !excl.has(key(p.kind, p.explicitId))) continue;
      // A person resuming it by hand (the id came by argv, no agents-io ancestor): it is theirs now.
      if (p.argvId === p.explicitId) excl.delete(key(p.kind, p.explicitId));
      else (hidden.add(p.owner), out.set(p.owner, { owner: p.owner, listed: false, reason: 'agents-io drives this session' }));
    }
    for (const owner of hidden) {
      this.drop(owner);
      this.hadBound.delete(owner);
      this.hadExplicit.delete(owner);
      this.hadCleared.delete(owner);
    }

    // 1. Explicit ids, for everyone (hidden ones too: their ids are reserved, never a candidate). Two
    // live holders of one id: the one started first has it, whatever order `ps` printed them in.
    this.explicit.clear();
    const byStart = [...procs].sort((a, b) => a.startSec - b.startSec || (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0));
    for (const p of byStart) {
      if (p.explicitId !== undefined && !this.explicit.has(key(p.kind, p.explicitId))) this.explicit.set(key(p.kind, p.explicitId), p.owner);
    }
    for (const p of procs) {
      if (hidden.has(p.owner) || p.explicitId === undefined) continue;
      const id = p.explicitId;
      if (this.explicit.get(key(p.kind, id)) !== p.owner) {
        this.drop(p.owner);
        out.set(p.owner, { owner: p.owner, listed: true, bound: false, kind: p.kind, nativeId: id, note: 'the same conversation is open in another terminal' });
        continue;
      }
      const path = files.find(p, id);
      if (path === undefined) {
        this.drop(p.owner);
        out.set(p.owner, { owner: p.owner, listed: true, bound: false, kind: p.kind, nativeId: id, note: 'starting: no transcript yet' });
        continue;
      }
      this.claim(p.owner, path, { kind: p.kind, nativeId: id, path, explicit: true });
      out.set(p.owner, { owner: p.owner, listed: true, bound: true, kind: p.kind, nativeId: id, path });
    }

    // 2. Sticky, and 3. a unique candidate: only for processes without any explicit id.
    const rest = procs.filter((p) => !hidden.has(p.owner) && p.explicitId === undefined);
    for (const p of rest) {
      if (p.blocked !== undefined) {
        this.drop(p.owner);
        out.set(p.owner, { owner: p.owner, listed: true, bound: false, kind: p.kind, note: p.blocked });
        continue;
      }
      const b = this.bound.get(p.owner);
      let keepSticky = b !== undefined && this.claims.get(b.path) === p.owner && files.exists(b.path) && (!b.explicit || p.evidenceUnavailable === true);
      if (keepSticky && b && !b.explicit && p.cwd !== undefined) {
        const cands = files.candidates(p);
        const cur = cands.find((c) => c.path === b.path);
        const curMtime = cur?.mtimeSec ?? p.startSec;
        const newerCompete = cands.some(
          (c) =>
            c.path !== b.path &&
            !c.empty &&
            !c.sidechain &&
            !c.notOurs &&
            !this.claims.has(c.path) &&
            !this.explicit.has(key(p.kind, c.nativeId)) &&
            !excl.has(key(p.kind, c.nativeId)) &&
            c.birthSec >= p.startSec - WINDOW_SEC &&
            c.mtimeSec > curMtime &&
            // One born with another agent there is that agent's start, not this one's next conversation.
            !procs.some((q) => q !== p && q.kind === p.kind && !hidden.has(q.owner) && sameCwd(q, p) && q.startSec >= c.birthSec - WINDOW_SEC && q.startSec <= c.birthSec),
        );
        if (newerCompete) {
          keepSticky = false;
          this.hadCleared.add(p.owner);
        }
      }
      if (keepSticky && b) {
        out.set(p.owner, { owner: p.owner, listed: true, bound: true, kind: b.kind, nativeId: b.nativeId, path: b.path });
        continue;
      }
      if (b) this.drop(p.owner);
      if (this.hadBound.has(p.owner)) {
        const defaultNote =
          this.hadExplicit.has(p.owner) || this.hadCleared.has(p.owner)
            ? 'its previous conversation ended or was cleared: waiting for the process to prove its new conversation'
            : p.kind === 'codex'
              ? 'no conversation of its own yet (Codex writes its rollout after the first message)'
              : 'no conversation of its own yet';
        out.set(p.owner, { owner: p.owner, listed: true, bound: false, kind: p.kind, note: p.note ?? defaultNote });
        continue;
      }
      out.set(p.owner, this.guess(p, procs, hidden, files, excl));
    }
    return out;
  }

  private guess(p: BindProc, procs: readonly BindProc[], hidden: Set<string>, files: BindFiles, excl: Set<string>): Binding {
    const unbound = (note: string, candidates?: BindChoice[]): Binding => ({ owner: p.owner, listed: true, bound: false, kind: p.kind, note, ...(candidates?.length ? { candidates } : {}) });
    if (p.cwd === undefined) return unbound(p.note ?? "its working directory is unknown: can't tell which conversation is its");
    const fits = files.candidates(p).filter(
      (c) =>
        !this.claims.has(c.path) &&
        !this.explicit.has(key(p.kind, c.nativeId)) &&
        !excl.has(key(p.kind, c.nativeId)) &&
        !c.empty &&
        !c.sidechain &&
        !c.notOurs &&
        c.birthSec >= p.startSec - WINDOW_SEC &&
        c.mtimeSec > p.startSec,
    );
    const where = p.cwd;
    const isCodex = p.kind === 'codex';
    if (fits.length === 0) return unbound(p.note ?? (isCodex ? 'no conversation of its own yet (Codex writes its rollout after the first message)' : 'no conversation of its own yet'));
    const same = (q: BindProc) => sameCwd(q, p);
    // No other live process of that kind here whose conversation is not bound by an explicit id
    // (unbound, or bound by a guess that may still move): nobody else live could have written these, and the one written last
    // is its conversation now, the rule sticky binding (2) already follows once it is bound.
    const others = procs.some((q) => q !== p && q.kind === p.kind && !hidden.has(q.owner) && same(q) && this.bound.get(q.owner)?.explicit !== true);
    if (!others && (!nativeKind(p.kind) || fits.length === 1)) {
      const byLast = [...fits].sort((a, b) => b.mtimeSec - a.mtimeSec || b.birthSec - a.birthSec);
      const top = byLast[0]!;
      const next = byLast[1];
      if (!next || next.mtimeSec < top.mtimeSec) {
        this.claim(p.owner, top.path, { kind: p.kind, nativeId: top.nativeId, path: top.path, explicit: false });
        return { owner: p.owner, listed: true, bound: true, kind: p.kind, nativeId: top.nativeId, path: top.path };
      }
    }
    /** What a person could choose from when it can't be told: the last written first (`not_readable` detail). */
    const choices = (list: readonly BindCandidate[]): BindChoice[] =>
      [...list]
        .sort((a, b) => b.mtimeSec - a.mtimeSec || b.birthSec - a.birthSec)
        .slice(0, CHOICES_MAX)
        // To the minute: a conversation being written does not change the list every scan.
        .map((x) => ({ nativeId: x.nativeId, lastAt: Math.floor(x.mtimeSec / 60) * 60_000 }));
    let c: BindCandidate;
    if (fits.length > 1) {
      // Among multiple candidates written after `p` started, if exactly one was born in `p`'s startup
      // window AND was modified strictly after every other candidate's creation and last write, it is
      // still `p`'s active conversation (later files belonged to other processes).
      const bornWith = fits.filter((x) => x.birthSec >= p.startSec && x.birthSec <= p.startSec + WINDOW_SEC);
      const sole = bornWith.length === 1 ? bornWith[0]! : undefined;
      const proved = !nativeKind(p.kind) && sole !== undefined && fits.every((o) => o === sole || (sole.mtimeSec > o.mtimeSec && sole.mtimeSec > o.birthSec));
      if (!proved) {
        const settle = isCodex
          ? sole !== undefined
            ? '; another conversation was active more recently — send a message in its terminal or reopen with `codex resume <id>`'
            : '; reopen with `codex resume <id>` or wait for herdr to report its session id'
          : '';
        return unbound(`${fits.length} conversations in ${where} could be its: can't tell them apart${settle}`, choices(fits));
      }
      c = sole;
    } else {
      c = fits[0]!;
    }
    // Processes of that kind there that could have written it: started just before it was born, without a file of their own.
    const rivals = procs.filter(
      (q) =>
        q.kind === p.kind &&
        !hidden.has(q.owner) &&
        same(q) &&
        q.startSec >= c.birthSec - WINDOW_SEC &&
        q.startSec <= c.birthSec &&
        !(this.bound.get(q.owner) && this.claims.get(this.bound.get(q.owner)!.path) === q.owner),
    );
    if (rivals.length !== 1 || rivals[0] !== p) {
      if (rivals.length > 1) {
        return unbound(`${rivals.length} agents in ${where} started within ${WINDOW_SEC} s: can't tell them apart${isCodex ? '; reopen one with `codex resume <id>`' : ''}`, choices(fits));
      }
      return unbound(
        isCodex
          ? `its conversation did not start within ${WINDOW_SEC} s of the process (paused at a startup prompt, or switched with /new or /resume): can't tell whose it is; reopen with \`codex resume <id>\``
          : `its conversation did not start with it: can't tell whose it is`,
        choices(fits),
      );
    }
    this.claim(p.owner, c.path, { kind: p.kind, nativeId: c.nativeId, path: c.path, explicit: false });
    return { owner: p.owner, listed: true, bound: true, kind: p.kind, nativeId: c.nativeId, path: c.path };
  }

  /** What to keep across a restart: every live claim and binding, and the latest `maxRetired` retired paths. */
  state(maxRetired = MAX_RETIRED): BinderState {
    const owned: [string, string][] = [];
    const retired: [string, string][] = [];
    for (const [p, o] of this.claims) (o ? owned : retired).push([p, o]);
    return {
      v: 1,
      claims: [...retired.slice(Math.max(0, retired.length - maxRetired)), ...owned],
      bound: [...this.bound].map(([o, b]) => [o, { ...b }]),
      hadBound: [...this.hadBound],
      hadExplicit: [...this.hadExplicit],
      hadCleared: [...this.hadCleared],
    };
  }

  /** Take a saved `state` (before the first round); false, and nothing taken, when it is not one. */
  restore(raw: unknown): boolean {
    if (!raw || typeof raw !== 'object') return false;
    const r = raw as Record<string, unknown>;
    const hadBound = strs(r.hadBound);
    const hadExplicit = strs(r.hadExplicit);
    const hadCleared = strs(r.hadCleared);
    if (r.v !== 1 || !Array.isArray(r.claims) || !Array.isArray(r.bound) || !hadBound || !hadExplicit || !hadCleared) return false;
    const claims = r.claims.filter((c): c is [string, string] => Array.isArray(c) && c.length === 2 && typeof c[0] === 'string' && c[0] !== '' && typeof c[1] === 'string');
    const bound = r.bound.filter((e): e is BinderState['bound'][number] => {
      if (!Array.isArray(e) || e.length !== 2 || typeof e[0] !== 'string') return false;
      const b = e[1] as Record<string, unknown> | null;
      return !!b && typeof b === 'object' && typeof b.kind === 'string' && KINDS.has(b.kind) && typeof b.nativeId === 'string' && typeof b.path === 'string' && typeof b.explicit === 'boolean';
    });
    for (const [p, o] of claims) this.claims.set(p, o);
    // A binding only where its path is still claimed for its owner.
    for (const [o, b] of bound) if (this.claims.get(b.path) === o) this.bound.set(o, { kind: b.kind, nativeId: b.nativeId, path: b.path, explicit: b.explicit });
    for (const o of hadBound) this.hadBound.add(o);
    for (const o of hadExplicit) this.hadExplicit.add(o);
    for (const o of hadCleared) this.hadCleared.add(o);
    return true;
  }

  /**
   * A person chose `nativeId` (at `path`) for `owner`, an unbound process whose refusal offered it
   * (rule 4, `observe.choose`): bound as a guess is (not explicit: it stays while its file does, and
   * follows a newer conversation as rule 2 does), even on a retired path; refused (false) when a live
   * process holds that id explicitly or another owner has the file.
   */
  choose(owner: string, kind: ObservedKind, nativeId: string, path: string): boolean {
    const held = this.claims.get(path);
    if (held && held !== owner) return false;
    const explicitOwner = this.explicit.get(key(kind, nativeId));
    if (explicitOwner !== undefined && explicitOwner !== owner) return false;
    this.claim(owner, path, { kind, nativeId, path, explicit: false });
    return true;
  }

  /** Take `path` for `owner`: every other path it held is retired; an owner that had `path` loses its binding. */
  private claim(owner: string, path: string, b: { kind: ObservedKind; nativeId: string; path: string; explicit: boolean }): void {
    for (const [p, o] of this.claims) if (o === owner && p !== path) this.claims.set(p, '');
    const prev = this.claims.get(path);
    if (prev && prev !== owner) this.bound.delete(prev);
    this.claims.set(path, owner);
    this.bound.set(owner, b);
    this.hadBound.add(owner);
    if (b.explicit) this.hadExplicit.add(owner);
  }

  /** The owner holds nothing now: its paths are retired. */
  private drop(owner: string): void {
    for (const [p, o] of this.claims) if (o === owner) this.claims.set(p, '');
    this.bound.delete(owner);
  }
}
