import { backgroundCallStatus as callStatus, backgroundRun, execSrc, parseExecSrc, type ExecEv, type HarnessEvent, type SessionEvent } from '@agents-io/protocol';
import type { TurnView } from './filter.js';

const MAX_WORKFLOWS = 256;

interface Launch {
  src: string;
  esid: string;
  agentId: string;
  kind: string;
  committed: boolean;
}

export class WorkflowFence {
  private turnId?: string;
  private readonly launches = new Map<string, Launch | null>();
  // A newer turn always closes the original fence. A separate, exact two-cursor
  // receipt can still resolve the task, never reopen the turn or append its text.
  private readonly pending = new Map<string, Launch & { turnId: string; end: string }>();
  private settlement?: string;
  private settled = false;

  constructor(
    private readonly sessionKey: string,
    private readonly generation: number,
    private readonly read: (sessionKey: string, fromSeq: number) => SessionEvent[],
    private seq = 0,
  ) {}

  reset(seq: number): void {
    this.pending.clear();
    this.clearTurn(seq);
  }

  private clearTurn(seq: number): void {
    this.seq = seq;
    this.turnId = undefined;
    this.launches.clear();
    this.settlement = undefined;
    this.settled = false;
  }

  private refresh(): void {
    for (const row of this.read(this.sessionKey, this.seq)) {
      if (row.sessionKey !== this.sessionKey || row.seq !== this.seq + 1) {
        this.reset(this.seq);
        return;
      }
      this.seq = row.seq;
      const body = row.body;
      if (body.t === 'turn.started' || body.t === 'turn.adopted') {
        if (row.generation !== this.generation || this.turnId === body.turnId) {
          this.reset(row.seq);
          continue;
        }
        if (this.settled && this.settlement && this.turnId) {
          for (const [key, launch] of this.launches) {
            if (launch?.committed && this.pending.size < MAX_WORKFLOWS) {
              this.pending.set(key, { ...launch, end: this.settlement, turnId: this.turnId });
            }
          }
        }
        this.clearTurn(row.seq);
        this.turnId = body.turnId;
      } else if (body.t === 'turn.completed' && body.turnId === this.turnId) {
        if (this.settled || !this.settlement || row.src !== this.settlement || row.generation !== this.generation ||
            row.turnId !== this.turnId || row.parentItemId !== undefined || body.status !== 'completed') this.launches.clear();
        this.settled = true;
      } else if (body.t === 'notice' && body.code === 'session_ended') {
        this.reset(row.seq);
      } else if (body.t === 'item.started' && body.item) {
        const key = body.item.itemId;
        this.pending.delete(key);
        if (this.launches.has(key)) this.launches.set(key, null);
      } else if (body.t === 'item.completed' && body.item) {
        const key = body.item.itemId;
        this.pending.delete(key);
        const launch = this.launches.get(key);
        if (launch) {
          const prior = backgroundRun(row);
          if (
            !launch.committed && !this.settled && row.src === launch.src && row.generation === this.generation &&
            row.visibility === 'participants' && prior?.run === 'running' && prior.turnId === this.turnId && prior.agentId === launch.agentId && prior.kind === launch.kind
          ) {
            launch.committed = true;
          } else this.launches.set(key, null);
        } else if (row.turnId === this.turnId && backgroundRun(row) && this.launches.size < MAX_WORKFLOWS) {
          this.launches.set(key, null);
        }
      }
    }
  }

  ending(frame: ExecEv, journal: string): void {
    const { body, turnId } = frame.e;
    if (body.t !== 'turn.completed' || body.turnId !== this.turnId || body.status !== 'completed' || turnId !== this.turnId ||
        frame.e.parentItemId !== undefined || frame.e.durability !== 'durable' || frame.gen !== this.generation) return;
    for (const [key, launch] of this.launches) {
      if (launch && launch.esid !== frame.esid) this.launches.set(key, null);
    }
    this.settlement = execSrc(journal, frame.bid, frame.x);
  }

  admit(frame: ExecEv, journal: string, turns: TurnView): HarnessEvent | undefined {
    const candidate = backgroundRun(frame.e);
    if (!candidate) return;
    const { itemId, turnId, agentId, run, kind } = candidate;
    const src = execSrc(journal, frame.bid, frame.x);
    if (!parseExecSrc(src) || frame.gen !== this.generation || !turns.opened(turnId)) return;
    this.refresh();
    const older = turnId !== this.turnId;
    const finished = older || this.settled;
    if (older && (!frame.task || run === 'running')) return;
    if (!turns.activeTurn || turns.activeTurn() !== (this.settled ? undefined : this.turnId)) return;
    if (turns.settled(turnId) !== (finished ? 'completed' : undefined)) return;
    if (run === 'running') {
      if (this.settled || this.launches.has(itemId) || this.launches.size >= MAX_WORKFLOWS) return;
      this.launches.set(itemId, { src, esid: frame.esid, agentId, kind, committed: false });
    } else {
      const previous = older ? this.pending.get(itemId) : undefined;
      if (older && previous?.turnId !== turnId) return;
      const launch = older ? previous : this.launches.get(itemId);
      if (!launch?.committed || launch.agentId !== agentId || launch.kind !== kind || launch.esid !== frame.esid) return;
      const prior = parseExecSrc(launch.src);
      if (!prior || prior.jid !== journal || prior.bid !== frame.bid || prior.x >= frame.x) return;
      if (finished) {
        const at = previous?.end ?? this.settlement;
        const end = at && parseExecSrc(at);
        if (!end || end.jid !== journal || end.bid !== frame.bid || end.x <= prior.x || end.x >= frame.x) return;
        if (frame.task && (frame.task.launchX !== prior.x || frame.task.endX !== end.x)) return;
      }
      if (older) this.pending.delete(itemId);
      else this.launches.set(itemId, null);
    }
    const command = frame.e.body.t === 'item.completed' ? frame.e.body.item.execution : undefined;
    return {
      ts: finished ? Date.now() : frame.e.ts, src, itemId, ...(finished ? {} : { turnId }),
      level: 'detail', audience: 'commentary', durability: 'durable',
      body: { t: 'item.completed', item: kind === 'command' ? {
        itemId, type: 'command', title: 'Command', status: callStatus(run),
        execution: { jobId: agentId, background: true, run,
          ...(Number.isSafeInteger(command?.exitCode) ? { exitCode: command!.exitCode } : {}),
          ...(Number.isSafeInteger(command?.durationMs) && command!.durationMs! >= 0 ? { durationMs: command!.durationMs } : {}),
        },
      } : {
        itemId, type: 'subagent', title: kind === 'workflow' ? 'Workflow' : 'Subagent', status: callStatus(run),
        detail: { kind: 'subagent', ...(kind === 'workflow' ? { agentType: 'workflow' } : {}), agentId, background: true, run },
      } },
    };
  }
}
