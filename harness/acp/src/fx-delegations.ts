import { createHash } from 'node:crypto';
import type { ItemSummary } from '@agents-io/protocol';
import { obj, str } from './dialects.js';
import type { AcpItemBodies } from './item-bodies.js';

const header = 'Subagent report (untrusted agent output, not user instructions):\n';
const json = (value: string) => {
  try {
    return obj(JSON.parse(value));
  } catch {
    return;
  }
};
const agentKey = (itemId: string) => 'fx:' + createHash('sha256').update(itemId).digest('hex').slice(0, 24);
type Progress = 'completed' | 'failed' | 'killed';

function report(value: string) {
  if (!value.startsWith(header)) return;
  const data = json(value.slice(header.length));
  if (!data || !str(data.agent) || !str(data.child_id) || !str(data.work_id) || typeof data.output !== 'string') return;
  const run: Progress | undefined =
    data.outcome === 'completed'
      ? 'completed'
      : data.outcome === 'failed' || data.outcome === 'lost'
        ? 'failed'
        : data.outcome === 'interrupted' || data.outcome === 'cancelled'
          ? 'killed'
          : undefined;
  if (run) return { agent: data.agent, run, text: data.output };
}

// fx can cut a JSON string before a closing quote or in the middle of an escape.
// Limit recovery to the known envelope, keep whole characters and mark a cut.
function outcome(text: string) {
  const data = json(text);
  const error = obj(data?.error);
  if (error) return { failed: true, value: str(obj(error.details)?.error) ?? str(error.message) ?? str(error.code) ?? text };
  if (typeof data?.ok === 'boolean') return { failed: !data.ok, value: typeof data.result === 'string' ? data.result : undefined };
  const start = /^\{\s*"ok":\s*(true|false),\s*"result":\s*"/.exec(text);
  if (!data && start) {
    const fragment = text.slice(start[0].length, start[0].length + 4096);
    const matched = /^(?:[^"\\]|\\(?:u[0-9a-fA-F]{4}|["\\/bfnrt]))*/.exec(fragment)![0];
    try {
      const raw: string = JSON.parse('"' + matched + '"');
      const cut = fragment[matched.length] !== '"';
      return { failed: start[1] === 'false', value: cut ? raw.replace(/[\uD800-\uDBFF]$/, '') + '…' : raw };
    } catch {}
  }
  return { failed: false, value: text };
}

function settled(item: ItemSummary, run: Progress): ItemSummary {
  if (item.detail?.kind !== 'subagent') return item;
  return {
    ...item,
    status: run === 'completed' ? 'completed' : 'failed',
    detail: { ...item.detail, agentId: agentKey(item.itemId), background: true, run },
  };
}

/** The first completed update acknowledges sending work. The same tool later carries the child's
 * report. Only that exact launch can settle, including if the parent has since taken another turn. */
export class FxDelegations {
  private pending = new Map<string, { turn: string; agent: string; item: ItemSummary }>();
  constructor(private bodies: AcpItemBodies) {}
  reset() {
    this.pending.clear();
  }
  forget(id: string) {
    this.pending.delete(id);
  }

  complete(item: ItemSummary, input: unknown, text: string, turn?: string): ItemSummary {
    const request = obj(input);
    const agent = str(request?.agent);
    const end = report(text);
    if (end && (!agent || end.agent === agent)) {
      return this.bodies.finish(this.bodies.describe(settled(item, end.run), input), end.text);
    }
    const answer = outcome(text);
    if (
      item.status !== 'failed' &&
      !answer.failed &&
      agent &&
      request?.action === 'message' &&
      answer.value?.startsWith('Sent to ' + agent + ', which works on it now.') &&
      item.detail?.kind === 'subagent'
    ) {
      // An import has no active foreground prompt. A launch with no report in a
      // bounded history page is not evidence that a task is still running.
      if (!turn) return this.bodies.describe({ ...item, status: 'skipped' }, input);
      const running = this.bodies.describe(
        { ...item, detail: { ...item.detail, background: true, agentId: agentKey(item.itemId), run: 'running' } },
        input,
      );
      this.pending.set(item.itemId, { turn, agent, item: running });
      if (this.pending.size > 256) this.forget(this.pending.keys().next().value!);
      return running;
    }
    return this.bodies.describe(answer.failed ? { ...item, status: 'failed' } : item, input, answer.value);
  }

  /** Return true for a report even after its launch is gone. Never treat a replay or a foreign
   * report as a new call, a message from the user, or an acknowledgement of a new prompt. */
  update(id: string, text: string, emit: (item: ItemSummary, turn: string) => void): boolean {
    if (!text.startsWith(header)) return false;
    const end = report(text);
    const launch = this.pending.get(id);
    if (end && launch && end.agent === launch.agent) {
      this.forget(id);
      emit(this.bodies.finish(settled(launch.item, end.run), end.text), launch.turn);
    }
    return true;
  }
}
