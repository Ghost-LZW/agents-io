import { execSrc, parseExecSrc, type ExecEv, type HarnessEvent, type SessionEvent } from '@agents-io/protocol';
import type { TurnView } from './filter.js';

const MAX_WORKFLOWS = 256;

// The launch call succeeds while its background job is still running.
function callStatus(run: 'running' | 'completed' | 'failed' | 'killed') {
  return run === 'failed' || run === 'killed' ? 'failed' : 'completed';
}

function backgroundRun(event: HarnessEvent) {
  const { body, itemId, turnId } = event;
  if (body.t !== 'item.completed' || event.parentItemId !== undefined || 'parentItemId' in body || 'turnId' in body) return;
  if (event.durability !== 'durable' || event.level !== 'detail' || event.audience !== 'commentary') return;
  if (typeof turnId !== 'string' || !turnId || turnId.length > 512 || typeof itemId !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(itemId)) return;
  const item = body.item;
  if (!item || item.itemId !== itemId || 'parentItemId' in item || 'turnId' in item) return;
  const d = item.type === 'subagent' && item.detail?.kind === 'subagent' ? item.detail : undefined;
  const command = item.type === 'command' ? item.execution : undefined;
  if ((!d?.background && !command?.background) || d?.updates) return;
  const kind = command ? 'command' : d?.agentType === 'workflow' ? 'workflow' : 'subagent';
  const agentId = d?.agentId ?? command?.jobId;
  const run = d?.run ?? command?.run;
  if (typeof agentId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(agentId)) return;
  if (run !== 'running' && run !== 'completed' && run !== 'failed' && run !== 'killed') return;
  if (item.status !== callStatus(run)) return;
  return { itemId, turnId, agentId, run, kind };
}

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
  private settlement?: string;
  private settled = false;

  constructor(
    private readonly sessionKey: string,
    private readonly generation: number,
    private readonly read: (sessionKey: string, fromSeq: number) => SessionEvent[],
    private seq = 0,
  ) {}

  reset(seq: number): void {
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
        this.reset(row.seq);
        if (row.generation === this.generation) this.turnId = body.turnId;
      } else if (body.t === 'turn.completed' && body.turnId === this.turnId) {
        if (this.settled || !this.settlement || row.src !== this.settlement || row.generation !== this.generation ||
            row.turnId !== this.turnId || row.parentItemId !== undefined || body.status !== 'completed') this.launches.clear();
        this.settled = true;
      } else if (body.t === 'item.completed' && body.item) {
        const key = body.item.itemId;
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
    if (turnId !== this.turnId) return;
    const status = turns.settled(turnId);
    if (!turns.activeTurn || turns.activeTurn() !== (this.settled ? undefined : turnId)) return;
    if (status !== (this.settled ? 'completed' : undefined)) return;
    if (run === 'running') {
      if (this.settled || this.launches.has(itemId) || this.launches.size >= MAX_WORKFLOWS) return;
      this.launches.set(itemId, { src, esid: frame.esid, agentId, kind, committed: false });
    } else {
      const launch = this.launches.get(itemId);
      if (!launch?.committed || launch.agentId !== agentId || launch.kind !== kind || launch.esid !== frame.esid) return;
      const prior = parseExecSrc(launch.src);
      if (!prior || prior.jid !== journal || prior.bid !== frame.bid || prior.x >= frame.x) return;
      if (this.settled) {
        const end = this.settlement && parseExecSrc(this.settlement);
        if (!end || end.jid !== journal || end.bid !== frame.bid || end.x <= prior.x || end.x >= frame.x) return;
      }
      this.launches.set(itemId, null);
    }
    return {
      ts: this.settled ? Date.now() : frame.e.ts, src, itemId, ...(this.settled ? {} : { turnId }),
      level: 'detail', audience: 'commentary', durability: 'durable',
      body: { t: 'item.completed', item: kind === 'command' ? {
        itemId, type: 'command', title: 'Command', status: callStatus(run),
        execution: { jobId: agentId, background: true, run },
      } : {
        itemId, type: 'subagent', title: kind === 'workflow' ? 'Workflow' : 'Subagent', status: callStatus(run),
        detail: { kind: 'subagent', ...(kind === 'workflow' ? { agentType: 'workflow' } : {}), agentId, background: true, run },
      } },
    };
  }
}
