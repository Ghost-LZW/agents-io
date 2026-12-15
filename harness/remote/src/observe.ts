import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { restoreDetached, restoreEach, type ChatAvailability, type KernelContext, type ModuleCliArgs, type SessionAdoptAnswer, type SessionAdoptArgs } from '@agents-io/protocol';
import { EnrollError } from './enroll.js';
import { isObservedSubagent, observationIssue, UNTRUSTED_OBSERVE_WARNING, type ExecutorHost, type ObservedView } from './host.js';
import { adoptedSessionKey, placedAdapterId } from './ids.js';
import type { ObserveRow } from './tables.js';

/*
 * Terminal agents a person started by hand on an executor's machine, on the host (docs/design/
 * observe-only §2.3, §8.1, increment 1b): the `executors` feature keeps each machine's last
 * `observed` list, follows every bound terminal as soon as it is listed (decision 68), reopens the
 * adopted sessions at start, and forgets one on the owner's word. Adopting records the adoption
 * (who, which machine and observe instance, the native ids) and opens (idempotently) the session
 * through `lanes.open` with `resume`, eagerly, as a placed session (decision 68): its place is its
 * machine's observe instance (`@<machine>/observe-claude`, kept as a created session's
 * `place:<key>`), its agent the configured one that runs that harness on that machine, else the
 * default agent (`agents.placed`), and its key one of that agent's (`s:<agent>:<id>`,
 * `adoptedSessionKey`). The executor serves it with its observe harness. It is then recorded,
 * listed, routed and run like any placed session of that agent; what its binding declares (typed
 * through its pane, a person's screen) is the one physical difference. Sessions adopted before keep
 * their keys (`observe:<machineId>/<nativeId>`, opaque ids): reopening them at start records their
 * place and agent the same way.
 *
 *   aio observe [--machine <m>]          the terminal agents of every machine, numbered
 *   aio observe follow <n|ref>           adopt, then attach to it
 *   aio observe adopt <n|ref>            adopt (it shows in `aio sessions`)
 *   aio observe forget <session>         stop following; the log stays
 *
 * A number is never trusted alone: it names the `ref` the last `aio observe` in this terminal
 * showed, and the command refuses when that entry is gone ("list changed").
 */

/** Maximum concurrent automatic adoptions in flight per host (bounds bursts when many terminals appear). */
export const AUTO_ADOPT_MAX_CONCURRENT = 4;

export type ObserveCommand =
  | { op: 'observed'; machine?: string }
  | { op: 'observed_warnings'; machine?: string }
  | { op: 'adopt'; ref: string; machine?: string }
  | { op: 'forget'; session: string };

/**
 * Where an adopted session runs and the agent its lane opens with: the placed instance of its
 * machine's observe instance, `@<machine>/<observe-instance>`, and the configured agent that runs
 * that harness kind on that machine, else the default agent (`agents.placed`; a session that has
 * an agent recorded keeps it). Undefined while its machine is not enrolled.
 */
export function adoptedPlace(kernel: KernelContext, host: ExecutorHost, row: Pick<ObserveRow, 'machine_id' | 'harness'>): { instance: string; agent: string | undefined } | undefined {
  const m = host.enroll.machineById(row.machine_id);
  if (!m) return undefined;
  const instance = placedAdapterId(m.name, row.harness);
  const kind = host.inventoryOf(row.machine_id).find((i) => i.name === row.harness)?.kind;
  return { instance, agent: kernel.agents?.placed?.(instance, kind) };
}

/** Open an adopted session's lane as a placed session's (`adoptedPlace`), eagerly, resuming `resume`. */
function openAdopted(kernel: KernelContext, sessionKey: string, placed: { instance: string; agent: string | undefined }, resume: string | undefined): Promise<unknown> {
  return kernel.lanes.open(sessionKey, placed.agent ?? placed.instance, { eager: true, ...(resume ? { resume } : {}), place: { instance: placed.instance } });
}

/** Reopen the adopted sessions' lanes (eagerly: their events flow without a turn), at start or on machine reconnect. */
export function reopenAdopted(kernel: KernelContext, host: ExecutorHost, machineId?: string): void {
  const inFlight = inFlightAdoptions.get(kernel);
  restoreEach(
    host.observeRows(),
    (row) => {
      if (machineId !== undefined && row.machine_id !== machineId) return;
      if (host.hasLiveBinding(row.session_key)) return;
      const placed = adoptedPlace(kernel, host, row);
      if (placed === undefined) throw new Error(`machine ${row.machine_id} is not enrolled`);
      if (inFlight?.has(row.session_key)) return;
      let lastNative: string | undefined;
      try {
        const ids = JSON.parse(row.native_ids) as unknown;
        if (Array.isArray(ids) && typeof ids.at(-1) === 'string') lastNative = ids.at(-1) as string;
      } catch {}
      if (lastNative) {
        const driven = host.drivenSessionForNative(row.machine_id, lastNative);
        if (driven !== undefined) {
          kernel.log(
            'warn',
            `observe: skipping reopen of ${row.session_key} because host-driven session ${driven} already owns conversation ${lastNative}`,
          );
          return;
        }
      }
      const resume = lastNative ? `${row.machine_id}/${lastNative}` : undefined;
      restoreDetached(
        'observed_session',
        row.session_key,
        () => openAdopted(kernel, row.session_key, placed, resume),
        {
          sessionKey: row.session_key,
          log: (l, m) => kernel.log(l, m),
          onFailure: (f) => kernel.reportRestoreFailure?.(f),
          formatMessage: (f) => `observe: reopening ${f.key}: ${f.reason}`,
        },
      );
    },
    {
      kind: 'observed_session',
      keyOf: (row) => row.session_key,
      sessionKeyOf: (row) => row.session_key,
      log: (l, m) => kernel.log(l, m),
      onFailure: (f) => kernel.reportRestoreFailure?.(f),
    },
  );
}

const fail = (code: string, message: string): never => {
  throw new EnrollError(code, message);
};

/** Map a binder/discovery unbound note to a stable machine-readable `ChatAvailability.reason` (observe-only §15.5). */
export function classifyUnboundReason(note: string | undefined): string {
  if (!note) return 'unbound';
  const low = note.toLowerCase();
  if (low.includes('starting') || low.includes('no transcript yet')) return 'starting';
  if (low.includes('started together') || low.includes("can't tell them apart") || low.includes('ambiguous')) return 'ambiguous';
  if (low.includes('another terminal')) return 'duplicate_session';
  if (low.includes('no registry file') || low.includes('no transcript') || low.includes('no explicit session id') || low.includes('no session id') || low.includes('did not report a session id') || low.includes('does not show this agy pane') || low.includes('herdr did not answer')) return 'no_transcript';
  if (low.includes('unsupported')) return 'unsupported_harness';
  return 'unbound';
}

/** Single adoptability verdict shared by `adoptObservedSession`, `chatAvailabilityOf`, `renderObserved`, `placementMachines`, `reconcileAutoAdopt`, and `aio observe --json`. */
export type AdoptabilityVerdict =
  | { ok: true; status: 'adopted'; session: string }
  | { ok: true; status: 'adoptable'; nativeId: string }
  | {
      ok: false;
      status: 'not_readable';
      code: string;
      reason: string;
      /** Detailed refusal message returned by `adoptObservedSession`. */
      message: string;
      /** Concise explanation shown in `aio observe`, `chatAvailabilityOf`, and `PlacementObserved`. */
      displayMessage: string;
      detail?: Record<string, unknown>;
    };

/**
 * Evaluate whether an observed entry is currently followed or adoptable.
 * Both list display (`bound` / `whyNot`) and `adoptObservedSession` use this single predicate so
 * "bound yes" is never shown for an entry that cannot be adopted.
 */
export function adoptabilityOf(
  e: ObservedView,
  opts: { ignoreAdoptError?: boolean; forAdopt?: boolean; host?: ExecutorHost } = {},
): AdoptabilityVerdict {
  if (isObservedSubagent(e)) {
    return {
      ok: false,
      status: 'not_readable',
      code: 'refused',
      reason: 'subagent',
      message: `${e.ref} is a subagent, not a standalone terminal agent`,
      displayMessage: 'subagent, not a standalone terminal agent',
      detail: { reason: 'subagent' },
    };
  }
  const issue = observationIssue(e);
  if (issue) {
    const message = issue === 'stale' ? 'terminal observation is stale' : 'terminal identity is inconsistent';
    return {
      ok: false, status: 'not_readable', code: 'unbound', reason: issue,
      message: `${e.ref} on ${e.machine}: ${message}`, displayMessage: message,
      detail: { machine: e.machine, ref: e.ref, reason: issue },
    };
  }
  const trusted = e.trusted ?? (opts.host ? opts.host.isObserveTrusted(e.machineId) : e.observeWarning === undefined);
  if (!trusted) {
    const warn = e.observeWarning ?? UNTRUSTED_OBSERVE_WARNING;
    return {
      ok: false,
      status: 'not_readable',
      code: 'untrusted',
      reason: 'untrusted_executor',
      message: warn,
      displayMessage: warn,
      detail: { machine: e.machine, reason: 'untrusted_executor' },
    };
  }
  if (e.session !== undefined && !opts.forAdopt) {
    return { ok: true, status: 'adopted', session: e.session };
  }
  if (!e.machineLive) {
    return {
      ok: false,
      status: 'not_readable',
      code: 'away',
      reason: 'machine_away',
      message: `machine ${e.machine} is away; its list is from ${new Date(e.at).toISOString()}`,
      displayMessage: 'machine is away',
      detail: { machine: e.machine, reason: 'machine_away' },
    };
  }
  if (!e.bound || e.nativeId === undefined) {
    const reason = classifyUnboundReason(e.note);
    const candidates = choicesOf(e);
    return {
      ok: false,
      status: 'not_readable',
      code: 'unbound',
      reason,
      message: `${e.ref} on ${e.machine} is not bound to a conversation: ${e.note ?? 'unknown'}`,
      displayMessage: e.note ?? 'not bound to a transcript',
      detail: { machine: e.machine, ref: e.ref, reason, ...(candidates ? { candidates } : {}) },
    };
  }
  const driven =
    opts.host
      ? opts.host.drivenSessionForNative(e.machineId, e.nativeId)
      : e.drivenSession !== undefined
        ? { sessionKey: e.drivenSession, ...(e.drivenLive !== undefined ? { live: e.drivenLive } : {}) }
        : undefined;
  if (driven) {
    return {
      ok: false,
      status: 'not_readable',
      code: 'native_in_use',
      reason: 'native_in_use',
      message: `conversation ${e.nativeId} belongs to driven session ${driven.sessionKey}; use that session instead`,
      displayMessage: `belongs to driven session ${driven.sessionKey}`,
      detail: { sessionKey: driven.sessionKey, nativeId: e.nativeId, ...('live' in driven && driven.live !== undefined ? { live: driven.live } : {}) },
    };
  }
  if (e.session !== undefined) {
    return { ok: true, status: 'adopted', session: e.session };
  }
  if (!opts.ignoreAdoptError && e.adoptError !== undefined) {
    return {
      ok: false,
      status: 'not_readable',
      code: e.adoptError.code,
      reason: e.adoptError.code,
      message: `not followed: ${e.adoptError.message}`,
      displayMessage: `not followed: ${e.adoptError.message}`,
      detail: { machine: e.machine, ref: e.ref, reason: e.adoptError.code },
    };
  }
  return { ok: true, status: 'adoptable', nativeId: e.nativeId };
}

/**
 * The conversations an unbound entry could be in, for a person to choose (`ExecObserved.candidates`,
 * the last written first), when its executor takes a choice (feature `observe.choose`); else undefined.
 */
function choicesOf(e: ObservedView): Array<{ nativeId: string; lastAt: number }> | undefined {
  if (e.bound || !Array.isArray(e.candidates) || !e.candidates.length || e.choose !== true) return undefined;
  return e.candidates.map((c) => ({ nativeId: c.nativeId, lastAt: c.lastAt }));
}

/** Chat availability for one `ObservedView` entry (observe-only §15.5): unbound among several conversations, the choices. */
export function chatAvailabilityOf(e: ObservedView): ChatAvailability {
  const v = adoptabilityOf(e);
  if (v.ok) return { status: v.status };
  const candidates = !e.bound && v.code === 'unbound' ? choicesOf(e) : undefined;
  return { status: 'not_readable', reason: v.reason, message: v.displayMessage, ...(candidates ? { candidates } : {}) };
}

/** Coalesced in-flight adoptions per kernel+sessionKey so concurrent opens share one `lanes.open`. */
const inFlightAdoptions = new WeakMap<KernelContext, Map<string, Promise<SessionAdoptAnswer>>>();

interface AutoAdoptCandidate {
  key: string;
  machineId: string;
  ref: string;
  nativeId: string;
}

interface DrivenReopenCandidate {
  sessionKey: string;
  machineId: string;
  machineName: string;
  ref: string;
  nativeId: string;
  liveGen: number;
  stamp: string;
}

interface AutoAdoptState {
  host: ExecutorHost;
  active: Set<string>;
  queued: Map<string, AutoAdoptCandidate>;
  drivenActive: Set<string>;
  drivenQueued: Map<string, DrivenReopenCandidate>;
  drivenAttempted: Map<string, string>;
  stopped: boolean;
}

const autoAdoptStates = new WeakMap<KernelContext, AutoAdoptState>();

/**
 * Whether one observed terminal entry should be followed now: every bound, trusted, live terminal
 * entry a person has not forgotten, in a multiplexer or not, exactly as a session the host started is
 * recorded from its first event (decision 68). One that a session already owns is followed again by
 * that same session.
 */
function shouldAutoAdopt(e: ObservedView): e is ObservedView & { nativeId: string } {
  const v = adoptabilityOf(e);
  return v.ok && v.status === 'adoptable' && !e.forgotten;
}

function drivenCandidate(e: ObservedView): e is ObservedView & { nativeId: string; drivenSession: string } {
  return e.machineLive && e.trusted !== false && !e.forgotten && e.bound && e.nativeId !== undefined &&
    e.where.mux === 'herdr' && !!e.where.pane && e.drivenSession !== undefined && !e.drivenLive && !observationIssue(e);
}

function drainAutoAdopt(kernel: KernelContext, state: AutoAdoptState): void {
  while (state.active.size + state.drivenActive.size < AUTO_ADOPT_MAX_CONCURRENT && (state.drivenQueued.size > 0 || state.queued.size > 0)) {
    if (state.stopped || kernel.stopping?.()) {
      state.queued.clear();
      state.drivenQueued.clear();
      return;
    }
    if (state.drivenQueued.size > 0 && kernel.reopenDrivenPane) {
      const nextDriven = state.drivenQueued.values().next().value;
      if (!nextDriven) return;
      state.drivenQueued.delete(nextDriven.sessionKey);
      const current = state.host.findLiveObservedByMachineId(nextDriven.machineId, nextDriven.ref, nextDriven.nativeId);
      if (!current || !drivenCandidate(current) || current.drivenSession !== nextDriven.sessionKey ||
          state.host.hasDrivenPendingOpen(nextDriven.machineId, nextDriven.nativeId)) continue;
      state.drivenAttempted.set(nextDriven.sessionKey, nextDriven.stamp);
      state.drivenActive.add(nextDriven.sessionKey);
      void kernel
        .reopenDrivenPane(nextDriven.sessionKey)
        .catch((err) => {
          if (state.stopped || kernel.stopping?.()) return;
          const msg = err instanceof Error ? err.message : String(err);
          kernel.log?.('warn', `observe: re-follow driven session ${nextDriven.sessionKey} (${nextDriven.machineName}/${nextDriven.ref}): ${msg}`);
        })
        .finally(() => {
          state.drivenActive.delete(nextDriven.sessionKey);
          if (state.stopped || kernel.stopping?.()) return;
          if (state.host.machineLiveGen(nextDriven.machineId) !== nextDriven.liveGen) {
            reconcileAutoAdopt(kernel, state.host, nextDriven.machineId);
            return;
          }
          drainAutoAdopt(kernel, state);
        });
      continue;
    }
    const next = state.queued.values().next().value;
    if (!next) return;
    state.queued.delete(next.key);
    const fresh = state.host.findLiveObservedByMachineId(next.machineId, next.ref, next.nativeId);
    if (!fresh || !shouldAutoAdopt(fresh)) continue;
    const startGen = state.host.machineLiveGen(fresh.machineId);
    const refollow = state.host.observeSessionForNative(fresh.machineId, fresh.nativeId) !== undefined;
    state.active.add(next.key);
    void adoptObservedSession(kernel, state.host, {
      ref: fresh.ref,
      machine: fresh.machine,
      by: refollow ? 'auto (re-follow)' : 'auto (listed)',
      waitForBound: false,
    })
      .then((r) => {
        if (state.stopped || kernel.stopping?.()) return;
        if (r.ok) {
          state.host.clearAdoptError(fresh.machineId, fresh.nativeId);
          if (!r.value.alreadyAdopted) {
            kernel.log?.('info', `observe: auto-adopt ${fresh.machine}/${fresh.ref} -> ${r.value.sessionKey}`);
          }
        } else if (state.host.machineLiveGen(fresh.machineId) === startGen) {
          state.host.recordAdoptError(fresh.machineId, fresh.nativeId, r.code, r.message);
          kernel.log?.('warn', `observe: auto-adopt ${fresh.machine}/${fresh.ref} (${fresh.nativeId}): ${r.code}: ${r.message}`);
        }
      })
      .catch((err) => {
        if (state.stopped || kernel.stopping?.()) return;
        if (state.host.machineLiveGen(fresh.machineId) === startGen) {
          const msg = err instanceof Error ? err.message : String(err);
          state.host.recordAdoptError(fresh.machineId, fresh.nativeId, 'failed', msg);
          kernel.log?.('warn', `observe: auto-adopt ${fresh.machine}/${fresh.ref} (${fresh.nativeId}): ${msg}`);
        }
      })
      .finally(() => {
        state.active.delete(next.key);
        if (state.stopped || kernel.stopping?.()) return;
        if (state.host.machineLiveGen(fresh.machineId) !== startGen) {
          reconcileAutoAdopt(kernel, state.host, fresh.machineId);
          return;
        }
        drainAutoAdopt(kernel, state);
      });
  }
}

/**
 * Follow every live observed terminal that should be followed (`shouldAutoAdopt`, decision 68), and
 * re-follow driven sessions whose conversation runs in a live herdr pane (observe-only §15.3).
 *
 * One idempotent, bounded reconciler called on host start (over stored lists of live machines),
 * when a machine's link comes up, when a list arrives, and when anything in the predicate changes.
 * At most `AUTO_ADOPT_MAX_CONCURRENT` adoptions run at once; any additional candidates queue
 * deduplicated by `<machineId>/<nativeId>` and drain as in-flight adoptions settle.
 */
export function reconcileAutoAdopt(kernel: KernelContext, host: ExecutorHost, machineId?: string): void {
  if (kernel.stopping?.()) return;
  let state = autoAdoptStates.get(kernel);
  if (!state || state.stopped) {
    state = {
      host,
      active: new Set(),
      queued: new Map(),
      drivenActive: new Set(),
      drivenQueued: new Map(),
      drivenAttempted: new Map(),
      stopped: false,
    };
    autoAdoptStates.set(kernel, state);
  } else {
    state.host = host;
  }
  const machine = machineId === undefined ? undefined : host.enroll.machineById(machineId);
  if (machineId !== undefined && !machine) return;
  const list = host.observedLists(machine?.name);
  for (const e of list) {
    if (machineId !== undefined && e.machineId !== machineId) continue;
    if (
      kernel.reopenDrivenPane &&
      drivenCandidate(e) &&
      !host.hasDrivenPendingOpen(e.machineId, e.nativeId)
    ) {
      const liveGen = host.machineLiveGen(e.machineId);
      const stamp = JSON.stringify([liveGen, e.ref, e.nativeId, e.where.server ?? 'default', e.where.pane]);
      if (!state.drivenActive.has(e.drivenSession) && state.drivenAttempted.get(e.drivenSession) !== stamp) {
        state.drivenQueued.set(e.drivenSession, {
          sessionKey: e.drivenSession,
          machineId: e.machineId,
          machineName: e.machine,
          ref: e.ref,
          nativeId: e.nativeId,
          liveGen,
          stamp,
        });
      }
      continue;
    }
    if (!shouldAutoAdopt(e)) continue;
    const key = `${e.machineId}/${e.nativeId}`;
    if (state.active.has(key)) continue;
    state.queued.set(key, {
      key,
      machineId: e.machineId,
      ref: e.ref,
      nativeId: e.nativeId,
    });
  }
  drainAutoAdopt(kernel, state);
}

/** Stop draining queued auto-adoptions for `kernel` (called on `executors` module stop). */
export function clearAutoAdopt(kernel: KernelContext): void {
  const state = autoAdoptStates.get(kernel);
  if (!state) return;
  state.stopped = true;
  state.queued.clear();
  state.drivenQueued.clear();
  state.drivenAttempted.clear();
  autoAdoptStates.delete(kernel);
}

function paneMatches(e: ObservedView, pane: NonNullable<SessionAdoptArgs['pane']>): boolean {
  const w = e.where;
  if (!w.pane || w.pane !== pane.id) return false;
  if (pane.mux && w.mux !== pane.mux) return false;
  if (pane.server !== undefined) {
    const actual = w.server ?? (w.mux === 'herdr' ? 'default' : undefined);
    if (actual !== pane.server) return false;
  }
  return true;
}

/** Wait briefly after a fresh adoption for `session.bound` and the initial history burst to reach the log. */
async function waitBoundAndHistory(kernel: KernelContext, sessionKey: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let bound = false;
  let lastHead = kernel.head(sessionKey);
  let quietSince = 0;
  while (Date.now() < deadline && !kernel.stopping()) {
    const head = kernel.head(sessionKey);
    if (!bound && head > 0) {
      bound = kernel.events(sessionKey, 0).some((ev) => ev.body.t === 'session.bound');
      if (bound) {
        lastHead = head;
        quietSince = Date.now();
      }
    } else if (bound) {
      if (head !== lastHead) {
        lastHead = head;
        quietSince = Date.now();
      } else if (Date.now() - quietSince >= 60) {
        return;
      }
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

/**
 * Adopt a hand-opened terminal agent on demand (feature `session.adopt`, observe-only §15.2).
 * Targets by `ref`, `(machine, pane)`, or `(machine?, nativeId)`. Idempotent and coalesced.
 */
export async function adoptObservedSession(
  kernel: KernelContext,
  host: ExecutorHost,
  args: SessionAdoptArgs & { by?: string; waitForBound?: boolean },
): Promise<{ ok: true; value: SessionAdoptAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }> {
  const hasRef = typeof args.ref === 'string' && args.ref.length > 0;
  const hasPane = args.pane !== undefined && typeof args.pane.id === 'string' && args.pane.id.length > 0;
  const hasNative = typeof args.nativeId === 'string' && args.nativeId.length > 0;
  if (!hasRef && !hasPane && !hasNative) {
    return { ok: false, code: 'invalid', message: 'session.adopt needs ref, pane, or nativeId' };
  }
  const list = host.observedLists(args.machine);
  // Defense-in-depth (EX-9): explicitly refuse adopting a harness-spawned subagent as a standalone session.
  for (const parent of list) {
    for (const child of parent.children ?? []) {
      if ((hasNative && child.id === args.nativeId) || (hasRef && child.id === args.ref)) {
        return {
          ok: false,
          code: 'refused',
          message: `${child.id} is a subagent of ${child.parent}, not a standalone terminal agent`,
          detail: { reason: 'subagent', parent: child.parent },
        };
      }
    }
  }
  // A terminal named by ref or pane together with a native id it is not bound to: a person's choice
  // among the conversations its entry offers (`candidates`, OV-2), told to its executor first.
  const offers = (e: ObservedView) => !e.bound && (hasRef || hasPane) && (choicesOf(e) ?? []).some((c) => c.nativeId === args.nativeId);
  const hits = list.filter((e) => {
    if (hasRef && e.ref !== args.ref && e.nativeId !== args.ref) return false;
    if (hasPane && !paneMatches(e, args.pane!)) return false;
    if (hasNative && e.nativeId !== args.nativeId && !offers(e)) return false;
    return true;
  });
  if (hits.length > 1) {
    return {
      ok: false,
      code: 'ambiguous',
      message: `target matches ${hits.length} terminal agents (${hits.map((h) => `${h.machine}/${h.ref}`).join(', ')}): specify machine or ref`,
      detail: { matches: hits.map((h) => ({ machine: h.machine, ref: h.ref })) },
    };
  }
  let e = hits[0];
  if (!e) {
    return { ok: false, code: 'not_found', message: 'no matching terminal agent is listed now' };
  }
  if (hasNative && offers(e) && adoptabilityOf({ ...e, bound: true, nativeId: args.nativeId! }, { host, ignoreAdoptError: true, forAdopt: true }).ok) {
    const r = await host.query(e.machineId, 'observe.choose', { ref: e.ref, nativeId: args.nativeId! });
    if (!r.ok) return { ok: false, code: r.error?.code ?? 'refused', message: `${e.machine}: ${r.error?.message ?? 'the choice was refused'}`, detail: { machine: e.machine, ref: e.ref, nativeId: args.nativeId! } };
    const { candidates: _c, note: _n, ...rest } = e;
    e = { ...rest, bound: true, nativeId: args.nativeId! };
  }
  const verdict = adoptabilityOf(e, { host, ignoreAdoptError: true, forAdopt: true });
  if (!verdict.ok) {
    return { ok: false, code: verdict.code, message: verdict.message, ...(verdict.detail ? { detail: verdict.detail } : {}) };
  }
  const nativeId = e.nativeId!;
  // Prefer the durable adoption row that already owns this native id. `e.session` is derived from
  // the same native-id map and can be ambiguous if stale rows cross-contain ids; the ownership
  // lookup is the authoritative key (and is unique once the write guard keeps ids exclusive).
  // A conversation adopted before (forgotten since too: a re-follow starts a new life of the same session) keeps its key.
  const known = host.observeSessionForNative(e.machineId, nativeId) ?? e.session ?? host.observeSessionForNative(e.machineId, nativeId, { forgotten: true });
  // Its machine's observe instance, as the adoption recorded it (an earlier adoption of the session keeps its own).
  const placed = adoptedPlace(kernel, host, { machine_id: e.machineId, harness: (known !== undefined ? host.observeRow(known)?.harness : undefined) ?? e.harness });
  if (!placed) return { ok: false, code: 'machine_unknown', message: `${e.machine} is not an enrolled machine` };
  const sessionKey = known ?? adoptedSessionKey(placed.agent, e.machineId, nativeId);
  const alreadyLive = e.session !== undefined && kernel.lanes?.has?.(sessionKey) === true;
  if (alreadyLive) {
    const placement = kernel.placement?.of?.(sessionKey);
    return { ok: true, value: { sessionKey, machine: e.machine, nativeId, alreadyAdopted: true, ...(placement ? { placement } : {}) } };
  }

  let map = inFlightAdoptions.get(kernel);
  if (!map) inFlightAdoptions.set(kernel, (map = new Map()));
  const existing = map.get(sessionKey);
  if (existing) {
    try {
      return { ok: true, value: await existing };
    } catch (err) {
      const code = (err as { code?: string }).code ?? 'refused';
      return { ok: false, code, message: (err as Error).message };
    }
  }

  const work = (async (): Promise<SessionAdoptAnswer> => {
    const priorRow = host.observeRow(sessionKey);
    const alreadyAdopted = e.session !== undefined;
    host.adoptObserved({ sessionKey, machineId: e.machineId, harness: e.harness, nativeId: e.nativeId!, by: args.by ?? 'owner (adopt)' });
    try {
      await openAdopted(kernel, sessionKey, placed, `${e.machineId}/${e.nativeId}`);
    } catch (err) {
      if (!priorRow) host.unadoptObserved(sessionKey);
      else if (!alreadyAdopted) host.observeEnded(sessionKey, 'ended');
      throw err;
    }
    if (args.waitForBound !== false) await waitBoundAndHistory(kernel, sessionKey);
    const placement = kernel.placement?.of?.(sessionKey);
    return { sessionKey, machine: e.machine, nativeId: e.nativeId!, alreadyAdopted, ...(placement ? { placement } : {}) };
  })();

  map.set(sessionKey, work);
  try {
    return { ok: true, value: await work };
  } catch (err) {
    const code = (err as { code?: string }).code ?? 'refused';
    return { ok: false, code, message: `${e.machine}: ${(err as Error).message}` };
  } finally {
    if (map.get(sessionKey) === work) map.delete(sessionKey);
  }
}

/** One `aio observe …` command in the daemon (`module.connect`). */
export async function observeCommand(kernel: KernelContext, host: ExecutorHost, c: ObserveCommand): Promise<unknown> {
  switch (c.op) {
    case 'observed':
      return host.observedLists(c.machine);
    case 'observed_warnings':
      return host.enroll
        .list()
        .filter((m) => m.state === 'approved' && (c.machine === undefined || m.name === c.machine) && !host.isObserveTrusted(m.machineId))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map((m) => ({ machine: m.name, warning: UNTRUSTED_OBSERVE_WARNING }));
    case 'adopt': {
      const r = await adoptObservedSession(kernel, host, { ref: c.ref, ...(c.machine ? { machine: c.machine } : {}), by: 'owner (cli)', waitForBound: false });
      if (!r.ok) return fail(r.code === 'not_found' ? 'gone' : r.code, r.code === 'not_found' ? `no terminal agent ${c.ref} in the observed lists now (list changed? run aio observe again)` : r.message);
      return { sessionKey: r.value.sessionKey, machine: r.value.machine, nativeId: r.value.nativeId };
    }
    case 'forget': {
      const row = host.observeRow(c.session) ?? fail('unknown', `${c.session} is not an observed session (aio observe lists them)`);
      const m = host.enroll.machineById(row.machine_id);
      const open = kernel.lanes.has(c.session) && host.observeForget(c.session, m?.name ?? row.machine_id);
      if (!open) {
        host.observeEnded(c.session, 'forgotten');
        return { session: c.session };
      }
      // The lane writes `session_ended` from the binding's stream, then the binding closes.
      for (let i = 0; i < 60 && !kernel.events(c.session, 0).some((e) => e.body.t === 'notice' && e.body.code === 'session_ended' && e.ts >= row.adopted_at); i++) await new Promise((r) => setTimeout(r, 50));
      await kernel.lanes.close?.(c.session, 'forgotten (aio observe forget)');
      return { session: c.session };
    }
  }
}

// ---- the CLI ---------------------------------------------------------------------------

/** Where the CLI keeps the list it last showed in this terminal (by its parent, the shell). */
const shownFile = () => join(tmpdir(), `aio-observe-${process.getuid?.() ?? 'u'}-${process.ppid}.json`);

function remember(list: ObservedView[]): void {
  try {
    writeFileSync(shownFile(), JSON.stringify(list.map((e) => ({ ref: e.ref, machine: e.machine }))), { mode: 0o600 });
  } catch {
    // a number then needs `aio observe` again
  }
}

function shown(): { ref: string; machine: string }[] | undefined {
  try {
    return JSON.parse(readFileSync(shownFile(), 'utf8')) as { ref: string; machine: string }[];
  } catch {
    return undefined;
  }
}

const time = (ms: number) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

const whereOf = (e: ObservedView) => [e.where.mux !== 'none' ? [e.where.mux, e.where.server, e.where.pane].filter(Boolean).join(' ') : '', e.where.terminal ?? ''].filter(Boolean).join(' · ') || '-';

/** One entry in `aio observe --json` output: every table column plus all adoptability predicate inputs. */
export interface ObservedJsonEntry {
  /** 1-based list index matching `aio observe adopt <#>` (null for untrusted-machine entries omitted from `#` lookup). */
  index: number | null;
  machine: string;
  machineId: string;
  machineLive: boolean;
  ref: string;
  harness: string;
  kind: ObservedView['kind'];
  where: ObservedView['where'];
  whereText: string;
  cwd: string | null;
  startedAt: number;
  at: number;
  rev: number;
  state: ObservedView['state'];
  input: ObservedView['input'];
  /** Unified predicate result: true only when followed or adoptable right now. */
  bound: boolean;
  /** Raw executor binding flag before host-side adoptability checks. */
  executorBound: boolean;
  /** True when the entry is not yet followed and can be adopted right now. */
  adoptable: boolean;
  /** Machine-readable reason when `!bound`, else null. */
  whyNot: string | null;
  /** Human-readable explanation when `!bound`, else null. */
  whyNotMessage: string | null;
  session: string | null;
  hasNativeId: boolean;
  nativeId: string | null;
  trusted: boolean;
  forgotten: boolean;
  drivenSession: string | null;
  adoptError: { code: string; message: string } | null;
  note: string | null;
  observeWarning: string | null;
  /** When the executor's good scan this list is from ended (epoch ms); null when it did not say. */
  scannedAt: number | null;
  /**
   * The machine's list is kept, not confirmed: its executor's scans fail (`ps` does not answer on a
   * loaded machine) or it has not listed yet since it started; since when (epoch ms) and why. Null: confirmed.
   */
  stale: { since: number; reason: string } | null;
  /** herdr did not answer for this entry's pane in the last scan: its pane, state and input are herdr's last word. */
  herdrStale: boolean;
}

/** Structured JSON payload printed by `aio observe [--machine <m>] --json`. */
export interface ObservedJsonOutput {
  entries: ObservedJsonEntry[];
  warnings: Array<{ machine: string; warning: string }>;
}

/** Build the structured JSON list for `aio observe --json`. */
export function formatObservedJson(
  list: ObservedView[],
  untrustedMachines?: ReadonlyArray<{ machine: string; warning?: string }> | ReadonlyMap<string, string>,
): ObservedJsonOutput {
  const warnings = new Map<string, string>();
  if (untrustedMachines instanceof Map) {
    for (const [m, w] of untrustedMachines) warnings.set(m, w);
  } else if (Array.isArray(untrustedMachines)) {
    for (const entry of untrustedMachines) {
      warnings.set(entry.machine, entry.warning ?? UNTRUSTED_OBSERVE_WARNING);
    }
  }
  for (const e of list) {
    if (e.observeWarning && !warnings.has(e.machine)) warnings.set(e.machine, e.observeWarning);
  }
  let trustedIndex = 0;
  const entries: ObservedJsonEntry[] = list.map((e) => {
    const warning = e.observeWarning ?? warnings.get(e.machine);
    const trusted = (e.trusted ?? true) && warning === undefined;
    const view: ObservedView = { ...e, trusted, ...(warning ? { observeWarning: warning } : {}) };
    const v = adoptabilityOf(view);
    const index = trusted ? ++trustedIndex : null;
    return {
      index,
      machine: e.machine,
      machineId: e.machineId,
      machineLive: e.machineLive,
      ref: e.ref,
      harness: e.harness,
      kind: e.kind,
      where: e.where,
      whereText: whereOf(e),
      cwd: e.cwd ?? null,
      startedAt: e.startedAt,
      at: e.at,
      rev: e.rev,
      state: e.state,
      input: e.input,
      bound: v.ok,
      executorBound: e.bound,
      adoptable: v.ok && v.status === 'adoptable',
      whyNot: v.ok ? null : v.reason,
      whyNotMessage: v.ok ? null : v.displayMessage,
      session: e.session ?? null,
      hasNativeId: e.nativeId !== undefined,
      nativeId: e.nativeId ?? null,
      trusted,
      forgotten: e.forgotten === true,
      drivenSession: e.drivenSession ?? null,
      adoptError: e.adoptError ? { code: e.adoptError.code, message: e.adoptError.message } : null,
      note: e.note ?? null,
      observeWarning: warning ?? null,
      scannedAt: e.scannedAt ?? null,
      stale: e.stale ? { since: e.stale.since, reason: e.stale.reason } : null,
      herdrStale: e.herdrStale === true,
    };
  });
  return {
    entries,
    warnings: [...warnings.entries()].map(([machine, warning]) => ({ machine, warning })),
  };
}

export function renderObserved(
  list: ObservedView[],
  untrustedMachines?: ReadonlyArray<{ machine: string; warning?: string }> | ReadonlyMap<string, string>,
): string {
  const warnings = new Map<string, string>();
  if (untrustedMachines instanceof Map) {
    for (const [m, w] of untrustedMachines) warnings.set(m, w);
  } else if (Array.isArray(untrustedMachines)) {
    for (const entry of untrustedMachines) {
      warnings.set(entry.machine, entry.warning ?? UNTRUSTED_OBSERVE_WARNING);
    }
  }
  for (const e of list) {
    if (e.observeWarning && !warnings.has(e.machine)) warnings.set(e.machine, e.observeWarning);
  }
  const trusted = list.filter((e) => !warnings.has(e.machine));
  const warningBlock =
    warnings.size > 0
      ? [...warnings.entries()].map(([m, w]) => `${m}: ${w}`).join('\n') + '\n'
      : '';
  if (!trusted.length) {
    if (warningBlock) return warningBlock;
    return (
      'no terminal agents seen: an executor lists the terminal agents started by hand on its machine.\n' +
      'On that machine (this one too): aio exec join <invite link>   (invite it here: aio executor invite <name>)\n'
    );
  }
  const head = ['#', 'machine', 'ref', 'harness', 'where', 'cwd', 'started', 'state', 'input', 'bound'];
  const rows = trusted.map((e, i) => {
    const v = adoptabilityOf(e);
    return [
      String(i + 1),
      e.machine + (e.machineLive ? (e.stale ? ` (stale since ${time(e.stale.since)})` : '') : ` (away, last seen ${time(e.at)})`),
      e.ref,
      e.kind === 'claude-code' ? 'claude' : e.kind,
      whereOf(e),
      e.cwd ?? '-',
      time(e.startedAt),
      e.state,
      e.input,
      v.ok ? (v.status === 'adopted' ? `yes  → ${v.session}` : 'yes') : `no  (${v.displayMessage})`,
    ];
  });
  const widths = head.map((h, c) => Math.max(h.length, ...rows.map((r) => (c === head.length - 1 ? 0 : r[c]!.length))));
  const fmt = (r: string[]) => '  ' + r.map((s, c) => (c === r.length - 1 ? s : s.padEnd(widths[c]!))).join('  ');
  return [fmt(head), ...rows.map(fmt)].join('\n') + '\nfollow one: aio observe follow <#|ref>   (adopt without attaching: aio observe adopt <#|ref>)\n' + warningBlock;
}

type Ask = (socket: string, cmd: ObserveCommand) => Promise<{ ok: true; value: unknown } | { ok: false; code: string; message: string }>;

/** `aio observe …`: 0 done, 1 refused, 2 usage, 69 no daemon. */
export async function observeCli(a: ModuleCliArgs, ask: Ask): Promise<number> {
  const [op, arg, ...more] = a.positionals;
  const usage = () => (process.stderr.write('usage: aio observe [--machine <m>] [--json] | follow <#|ref> | adopt <#|ref> [--json] | forget <session> [--json]\n'), 2);
  const machine = typeof a.options.machine === 'string' ? a.options.machine : undefined;
  const json = a.options.json === true;
  if (more.length) return usage();
  const isList = op === undefined || op === 'list';
  const isFollow = op === 'follow';
  const isAdopt = op === 'adopt';
  const isForget = op === 'forget';
  if (isList && arg !== undefined) return usage();
  if ((isFollow || isAdopt || isForget) && !arg) return usage();
  if (isFollow && json) return usage();
  if (!isList && !isFollow && !isAdopt && !isForget) return usage();
  let socket: string;
  try {
    socket = a.socket();
  } catch (e) {
    process.stderr.write(`aio observe: ${(e as Error).message}\n`);
    return 2;
  }
  const refused = (r: { code: string; message: string }) => {
    process.stderr.write(`aio observe: ${r.code === 'unsupported' ? 'this daemon does not run executors (the executors section of its config)' : r.message}\n`);
    return r.code === 'unreachable' ? 69 : r.code === 'unsupported' ? 2 : 1;
  };
  if (isList) {
    const r = await ask(socket, { op: 'observed', ...(machine ? { machine } : {}) });
    if (!r.ok) return refused(r);
    const list = r.value as ObservedView[];
    let warnings: Array<{ machine: string; warning: string }> = [];
    try {
      const wr = await ask(socket, { op: 'observed_warnings', ...(machine ? { machine } : {}) });
      if (wr.ok && Array.isArray(wr.value)) warnings = wr.value as Array<{ machine: string; warning: string }>;
    } catch {
      // Older daemon without observed_warnings: rely on entry-level observeWarning if any.
    }
    const untrusted = new Set(warnings.map((w) => w.machine));
    for (const e of list) if (e.observeWarning) untrusted.add(e.machine);
    remember(list.filter((e) => !untrusted.has(e.machine)));
    if (json) {
      process.stdout.write(`${JSON.stringify(formatObservedJson(list, warnings), null, 2)}\n`);
      return 0;
    }
    process.stdout.write(renderObserved(list, warnings));
    return 0;
  }
  if ((op === 'follow' || op === 'adopt') && arg) {
    if (op === 'follow' && json) return usage();
    let ref = arg;
    let m = machine;
    if (/^\d{1,3}$/.test(arg)) {
      const was = shown()?.[Number(arg) - 1];
      if (!was) return (process.stderr.write(`aio observe: no #${arg} in the list this terminal was shown: run aio observe first\n`), 1);
      ref = was.ref;
      m = was.machine;
    }
    const r = await ask(socket, { op: 'adopt', ref, ...(m ? { machine: m } : {}) });
    if (!r.ok) return refused(r.code === 'gone' && ref !== arg ? { code: 'gone', message: 'list changed: run aio observe again' } : r);
    const v = r.value as { sessionKey: string; machine: string; nativeId?: string };
    if (op === 'adopt') {
      process.stdout.write(json ? `${JSON.stringify(v, null, 2)}\n` : `following ${v.sessionKey} (on ${v.machine}); read only: type in its terminal\n`);
      return 0;
    }
    process.stdout.write(`following ${v.sessionKey} (on ${v.machine}); read only: type in its terminal\n`);
    // `aio attach` to it, in this terminal.
    return new Promise((done) => {
      const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, 'attach', '--session', v.sessionKey, '--socket', socket], { stdio: 'inherit' });
      child.once('exit', (code) => done(code ?? 1));
      child.once('error', () => done(1));
    });
  }
  if (op === 'forget' && arg) {
    const r = await ask(socket, { op: 'forget', session: arg });
    if (!r.ok) return refused(r);
    process.stdout.write(json ? `${JSON.stringify(r.value, null, 2)}\n` : `forgot ${arg}; its log stays (aio attach --session ${arg})\n`);
    return 0;
  }
  return usage();
}
