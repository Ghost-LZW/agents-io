import type { XmSessionEvent } from './projection.js';

/*
 * A subscription's live passing events, held for a moment and sent together: a streaming answer
 * is a frame per few characters (and reasoning more), every one of them queued by the hub for a
 * client that reads slowly, up to the 1024 frames past which it drops the client. Within the
 * window, consecutive text deltas of one turn and stream are one delta (their text joined, the
 * seq of the last), and of a step's progress only the latest is kept. Anything else is not held:
 * what is held goes out first, then it, so the order a client folds in is the log's, and a passing
 * event still carries the seq of the durable event before it in the log (which may be one no client
 * is sent: a harness's own).
 */
export class PassingWindow {
  private held: XmSessionEvent[] = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly ms: number,
    private readonly send: (x: XmSessionEvent) => void,
  ) {}

  /** Held (a text delta or a step's progress), or false: the caller sends what is held (`flush`), then the event. */
  take(x: XmSessionEvent): boolean {
    if (this.ms <= 0) return false;
    const b = x.body;
    if (b.t === 'text.delta') {
      const i = this.held.findLastIndex((y) => y.body.t === 'text.delta');
      const last = i >= 0 ? this.held[i]! : undefined;
      // Joined only with the delta right before it of the same turn and stream (a progress in between changes nothing a client draws).
      if (last && last.turnId === x.turnId && last.body.stream === b.stream) {
        this.held.splice(i, 1);
        this.held.push({ ...x, body: { ...b, delta: `${String(last.body.delta)}${String(b.delta)}` } });
      } else this.held.push(x);
    } else if (b.t === 'item.progress') {
      const i = this.held.findIndex((y) => y.body.t === 'item.progress' && y.body.itemId === b.itemId);
      if (i >= 0) this.held.splice(i, 1);
      this.held.push(x);
    } else return false;
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.ms);
      this.timer.unref();
    }
    return true;
  }

  /** Send what is held, in order. */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const out = this.held;
    this.held = [];
    for (const x of out) this.send(x);
  }

  /** The subscription ended: nothing held goes out. */
  drop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.held = [];
  }
}
