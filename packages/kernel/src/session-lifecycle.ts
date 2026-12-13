import type { Origin, SessionArchiveClose, SessionCloseAnswer, SessionEvent } from '@agents-io/protocol';
import type { LogFn, Outcome } from './gateway.js';

type CloseMode = 'end' | 'retire' | 'park';
type Close = (key: string, origin: Origin, mode: CloseMode, force: boolean) => Promise<Outcome>;
type Attempt = { changed: boolean; ended: boolean; turn?: string; wake?: () => void };
type Deferred = { mode: 'retire' | 'park'; by: Origin; tries: number; timer?: ReturnType<typeof setTimeout>; sending: boolean };

const delays = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000];
const transient = new Set(['session_busy', 'input_pending', 'herdr_unavailable', 'unreachable', 'close_failed', 'stopped']);
const failed = (code: string, message: string): Outcome => ({ ok: false, code, message });
const summary = (v: SessionCloseAnswer): SessionArchiveClose => ({
  state: v.state, ...(v.pane ? { pane: v.pane } : {}), ...(v.tab ? { tab: v.tab } : {}),
});

/**
 * The host owns the order of session transitions. A person ends a session before it disappears.
 * A dispatched worker can retire from inside its own last turn and finish closing afterwards.
 * A retry belongs to that retirement alone. Restoring or resuming invalidates it immediately.
 */
export class SessionLifecycle {
  private readonly ending = new Map<string, Attempt>();
  private readonly deferred = new Map<string, Deferred>();

  constructor(private readonly host: {
    manual: (key: string) => boolean;
    target: (key: string) => 'ended' | 'terminal' | 'headless';
    release: (key: string) => Promise<Outcome>;
    active: (key: string) => boolean;
    headlessTurn: (key: string) => string | undefined;
    interrupt: (key: string, turn: string, by: Origin) => Promise<Outcome>;
    close: Close;
    disposition: (key: string) => 'retire' | 'park' | undefined;
    log: LogFn;
  }) {}

  /** All automatic paths, including a transfer without an explicit owner request, share this decision. */
  automatic(key: string): boolean {
    return !this.host.manual(key) && !this.ending.has(key);
  }

  onEvent(e: SessionEvent): void {
    const key = e.sessionKey;
    const b = e.body;
    const pending = this.ending.get(key);
    const resumed = (b.t === 'input.admitted' && b.disposition !== 'observe_only') || (b.t === 'session.archived' && !b.archived);
    if (resumed) this.cancel(key);
    if (pending) {
      if (resumed || b.t === 'session.started' || b.t === 'turn.started' || b.t === 'turn.adopted' || b.t === 'session.bound') pending.changed = true;
      if ((b.t === 'notice' && b.code === 'session_ended') || (b.t === 'turn.completed' && b.turnId === pending.turn)) pending.ended = true;
      if (pending.changed || pending.ended) pending.wake?.();
    }
    if (b.t === 'turn.completed' || (b.t === 'session.state' && b.state === 'idle')) {
      const d = this.deferred.get(key);
      if (d && !d.sending) void this.attempt(key, d);
    }
  }

  /** Called only after the host has checked the caller. Commit visibility and the receipt together. */
  async end(key: string, by: Origin, force: boolean, commit: (close?: SessionArchiveClose) => Outcome): Promise<Outcome> {
    if (this.ending.has(key) || this.deferred.get(key)?.sending) return failed('close_pending', 'A close is already in progress.');
    const a: Attempt = { changed: false, ended: false };
    this.ending.set(key, a);
    this.cancel(key);
    try {
      let close: SessionArchiveClose | undefined;
      const target = this.host.target(key);
      if (target === 'ended') return commit({ state: 'not_running' });
      if (target === 'terminal') {
        const result = await this.host.close(key, by, 'end', force);
        if (!result.ok) return result;
        close = summary(result.value as SessionCloseAnswer);
        if (close.state === 'closed' || close.state === 'not_running') a.ended = true;
      } else {
        const turn = this.host.headlessTurn(key);
        if (turn === undefined) a.ended = true;
        else {
          if (!force) return failed('session_busy', 'The session has a running turn.');
          a.turn = turn;
          const result = await this.host.interrupt(key, turn, by);
          if (!result.ok) return result;
          if (this.host.headlessTurn(key) === undefined) a.ended = true;
        }
      }
      // A request to stop is not confirmation. Wait for the exact turn or terminal, never send a second close.
      if (!a.ended && !a.changed) await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        a.wake = () => { clearTimeout(timer); resolve(); };
      });
      if (target === 'headless' && a.ended && !a.changed) {
        // A harness may retain a live binding between turns. Put back restores history only.
        const released = await this.host.release(key);
        if (!released.ok) return released;
      }
      if (a.changed) return failed('session_changed', 'New activity arrived. The conversation was left in the list.');
      if (!a.ended) return failed('close_pending', 'The agent has not confirmed exit. The conversation was left in the list.');
      return commit(close && (close.state === 'pending' || close.state === 'closing') ? { ...close, state: 'closed' } : close);
    } finally {
      this.ending.delete(key);
    }
  }

  /** Only workers or explicit retirement requests can schedule a deferred close. */
  async afterRetirement(key: string, by: Origin, mode: Deferred['mode']): Promise<{ close?: SessionArchiveClose }> {
    if (this.host.target(key) !== 'terminal') return {};
    if (this.deferred.get(key)?.sending || this.ending.has(key)) return { close: { state: 'pending' } };
    this.cancel(key);
    const d: Deferred = { mode, by, tries: 0, sending: false };
    this.deferred.set(key, d);
    if (this.host.active(key)) return { close: { state: 'pending', message: 'the agent ends when the running turn ends' } };
    return { close: await this.attempt(key, d) };
  }

  private async attempt(key: string, d: Deferred): Promise<SessionArchiveClose> {
    if (d.timer) clearTimeout(d.timer);
    if (this.deferred.get(key) !== d || this.host.disposition(key) !== d.mode) {
      if (this.deferred.get(key) === d) this.cancel(key);
      return { state: 'skipped' };
    }
    d.sending = true;
    const r = await this.host.close(key, d.by, d.mode, false).catch((e: unknown) => failed('close_failed', String(e)));
    d.sending = false;
    const close: SessionArchiveClose = r.ok ? summary(r.value as SessionCloseAnswer) : { state: 'refused', code: r.code, message: r.message };
    if (this.deferred.get(key) !== d) return close;
    if (close.state === 'pending' || (close.state === 'refused' && transient.has(close.code ?? ''))) {
      const delay = delays[d.tries++];
      if (delay !== undefined) {
        d.timer = setTimeout(() => { if (!d.sending) void this.attempt(key, d); }, delay);
        d.timer.unref?.();
        return { ...close, state: 'pending', message: (close.message ?? close.code ?? 'not answered yet') + '; tried again when its turn ends' };
      }
    }
    this.cancel(key);
    if (close.state === 'refused' || close.state === 'pending') this.host.log('warn', 'retire ' + key + ': tab not closed: ' + (close.message ?? close.state));
    return close;
  }

  private cancel(key: string): void {
    const d = this.deferred.get(key);
    if (d?.timer) clearTimeout(d.timer);
    this.deferred.delete(key);
  }

  stop(): void {
    for (const key of this.deferred.keys()) this.cancel(key);
    for (const a of this.ending.values()) {
      a.changed = true;
      a.wake?.();
    }
  }
}
