import { backgroundRun, type ExecEv, type HarnessEvent } from '@agents-io/protocol';

// Preserved by PaneInput and the observe cursor's object spreads. Only the
// hosted AGY binding lifts this parser annotation into the journal.
export const agyWake = Symbol('agyWake');
export type AgyEvent = HarnessEvent & { [agyWake]?: ExecEv['agyWake'] };

interface Launch {
  turnId: string;
  kind: string;
  agentId: string;
  launchX: number;
  endX?: number;
}

/** This binding saw the call, the successful turn end and a later native notification.
 * Attach the two exact journal cursors to that one event. A recycled call id invalidates
 * the previous launch, even if the replacement is a foreground tool. The host verifies
 * both independently against committed rows in the same session and process. */
export class TaskReceipts {
  private gen?: number;
  private esid?: string;
  private readonly open = new Map<string, Launch>();

  observe(binding: Pick<ExecEv, 'gen' | 'esid'>, x: number, e: HarnessEvent): ExecEv['task'] {
    if (binding.gen !== this.gen || binding.esid !== this.esid) {
      this.open.clear();
      this.esid = binding.esid;
      this.gen = binding.gen;
    }
    const b = e.body;
    if (b.t === 'turn.completed') {
      for (const [id, launch] of this.open) {
        if (launch.turnId !== b.turnId) continue;
        if (launch.endX || b.status !== 'completed' || e.turnId !== b.turnId || e.parentItemId !== undefined) this.open.delete(id);
        else launch.endX = x;
      }
      return;
    }
    if (b.t !== 'item.started' && b.t !== 'item.completed') return;
    const id = b.item.itemId;
    const launch = this.open.get(id);
    const candidate = backgroundRun(e);
    if (!candidate) {
      if (!e.parentItemId) this.open.delete(id);
      return;
    }
    if (candidate.run === 'running') {
      if (launch) this.open.delete(id);
      else if (this.open.size < 256) {
        this.open.set(id, { turnId: candidate.turnId, agentId: candidate.agentId, kind: candidate.kind, launchX: x });
      }
      return;
    }
    if (!launch || candidate.turnId !== launch.turnId || candidate.agentId !== launch.agentId || candidate.kind !== launch.kind) return;
    this.open.delete(id);
    if (launch.endX && launch.launchX < launch.endX && launch.endX < x) return { launchX: launch.launchX, endX: launch.endX };
  }
}
