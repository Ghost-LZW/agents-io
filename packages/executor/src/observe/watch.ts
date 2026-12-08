import type { HarnessEvent } from '@agents-io/protocol';
import { harnessLabel, type PaneCards } from './cards.js';
import type { ScreenKind } from './screen.js';

/** Default cadence (ms) for background screen checks when the session is otherwise idle. */
export const DEFAULT_IDLE_WATCH_MS = 2000;

/** An open choiceless "waiting in the terminal" request tracked across restart cursors. */
export interface BlockedRequest {
  requestId: string;
  turnId?: string;
}

export interface ScreenWatchOptions {
  kind: ScreenKind;
  cards?: PaneCards;
  takesCards: () => boolean;
  hasPane: () => boolean;
  turnId: () => string | undefined;
  where: () => string;
  mintBase: (turnId: string | undefined, herdrBlocked: boolean) => string;
  emit: (events: HarnessEvent[]) => void;
  idleWatchMs?: number;
}

export interface SyncBlockedOptions {
  immediate?: boolean;
  lines?: string;
  title?: string;
  text?: string;
}

/**
 * Shared screen-card polling and choiceless blocked-request state machine for `ObserveSession` and
 * `PaneSession` across all terminal harnesses (`claude-code`, `codex`, `agy`).
 */
export class ScreenWatch {
  private _blocked: BlockedRequest | undefined;
  private restoredPending = false;
  private blockedSince: number | undefined;
  private blockedBase: string | undefined;
  private blockedDone: { base: string; n: number } | undefined;
  private lastIdleWatch = 0;
  private readonly idleWatchMs: number;

  constructor(private readonly o: ScreenWatchOptions) {
    this.idleWatchMs = o.idleWatchMs ?? DEFAULT_IDLE_WATCH_MS;
  }

  /** The choiceless request currently open (persisted in `ObsCursor.blocked`). */
  get blocked(): BlockedRequest | undefined {
    return this._blocked;
  }

  /** Restore an open choiceless request from a restart cursor. */
  restore(b: BlockedRequest | undefined): void {
    if (!b) return;
    this._blocked = { ...b };
    this.restoredPending = true;
  }

  /** Called right before `PaneCards` opens a structured card replacing any choiceless request. */
  beforeOpen(): void {
    const b = this._blocked;
    if (b) {
      const m = !this.blockedBase ? /^(.*):(\d+)$/.exec(b.requestId) : null;
      const base = this.blockedBase ?? m?.[1] ?? b.requestId;
      const n = this.blockedDone?.base === base ? this.blockedDone.n : m ? Number(m[2]) : 0;
      this.blockedDone = { base, n };
    }
    this.resolve();
  }

  /** Resolve the open choiceless request as answered in the terminal. */
  resolve(): void {
    const b = this._blocked;
    this.restoredPending = false;
    if (!b) return;
    this._blocked = undefined;
    this.o.emit([
      {
        ts: Date.now(),
        ...(b.turnId ? { turnId: b.turnId } : {}),
        level: 'detail',
        audience: 'status',
        durability: 'durable',
        body: { t: 'request.resolved', requestId: b.requestId, decision: null, by: { kind: 'harness', where: 'terminal' } },
      } as HarnessEvent,
    ]);
  }

  /** Close a choiceless request if the turn it belonged to has ended. */
  unblockIfTurnEnded(currentTurnId: string | undefined): void {
    if (this._blocked?.turnId !== undefined && this._blocked.turnId !== currentTurnId) this.resolve();
  }

  /** Poll `PaneCards` at active or idle cadence whenever a pane is available, then reconcile blocked state. */
  async poll(activeTurn: boolean, herdrBlocked: boolean, opts?: { sync?: boolean }): Promise<void> {
    const cards = this.o.cards;
    const active =
      herdrBlocked ||
      activeTurn ||
      this._blocked !== undefined ||
      this.blockedSince !== undefined ||
      cards?.card !== undefined ||
      cards?.hasUnrecognizedDialog === true ||
      cards?.hasCandidate === true;
    if (cards) {
      if (!this.o.hasPane()) {
        await cards.poll(false);
      } else if (active) {
        await cards.poll(true);
      } else {
        const now = Date.now();
        if (now - this.lastIdleWatch >= this.idleWatchMs) {
          this.lastIdleWatch = now;
          await cards.poll(true);
        }
      }
    }
    if (opts?.sync !== false) this.sync(herdrBlocked);
  }

  /** Reconcile `herdrBlocked` / `cards.hasUnrecognizedDialog` / `cards.feedbackVisible` into choiceless requests. */
  sync(herdrBlocked: boolean, opts?: SyncBlockedOptions): void {
    const cards = this.o.cards;
    if (cards?.feedbackVisible) {
      this.blockedDone = undefined;
      this.blockedSince = undefined;
      return this.resolve();
    }
    const blocked = herdrBlocked || cards?.hasUnrecognizedDialog === true;
    if (!blocked) {
      // Wait for at least one screen read before resolving a cursor-restored blocked request when cards can read.
      if (this._blocked && this.restoredPending && cards && this.o.takesCards() && this.o.hasPane() && !cards.hasRead) return;
      this.blockedDone = undefined;
      this.blockedSince = undefined;
      return this.resolve();
    }
    this.restoredPending = false;
    this.blockedSince ??= Date.now();
    if (this._blocked || cards?.busy) return;
    if (!opts?.immediate && cards && this.o.takesCards() && Date.now() - this.blockedSince < cards.graceMs) return;
    const turnId = this.o.turnId();
    const base = this.o.mintBase(turnId, herdrBlocked);
    const requestId = this.blockedDone?.base === base ? `${base}:${++this.blockedDone.n}` : base;
    this.blockedBase = base;
    this._blocked = { requestId, ...(turnId ? { turnId } : {}) };
    const where = this.o.where();
    const lines = opts?.lines ?? cards?.unrecognizedText;
    const title = opts?.title ?? `${harnessLabel(this.o.kind)} is waiting for an answer in its terminal`;
    const text = opts?.text ?? (lines ? `${lines}\n\nWaiting for an answer in its terminal (${where}).` : `Waiting for an answer in its terminal (${where}).`);
    this.o.emit([
      {
        ts: Date.now(),
        ...(turnId ? { turnId } : {}),
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        body: {
          t: 'request.opened',
          requestId,
          kind: 'question',
          title,
          risk: {},
          questions: [{ id: 'blocked', text }],
          allowedDecisions: [],
          allowAlways: false,
          defaultDeny: false,
        },
      } as HarnessEvent,
    ]);
  }
}
