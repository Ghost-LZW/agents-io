import type { ContentBlock, SessionEvent, SessionForkArgs } from '@agents-io/protocol';
import { LogTurns, turnLines } from '@agents-io/session';

export type BranchSource = {
  branchSession: string; branchSeq: number; branchMode: 'edit' | 'after';
  branchTurns: number; branchShortened: boolean; branchPrefix: number;
};

/** A portable branch has a fresh native conversation. Construct the context only from events before
 *  the cut, including a partially streamed turn up to that answer. Never read tools, decisions or
 *  the source's current brief (which can contain subsequent turns). */
export function forkInput(events: Iterable<SessionEvent>, args: SessionForkArgs, home: string) {
  const turns = new LogTurns();
  let found = false;
  let partial = false;
  let firstSeen = false;
  const media: ContentBlock[] = [];
  for (const event of events) {
    if (event.seq > args.seq) break;
    const body = event.body;
    const here = event.seq === args.seq;
    if (here) {
      if (event.audience === 'internal' || event.level === 'debug') return;
      if (args.mode === 'edit') {
        // Earlier observed terminals wrote a user_message item without an input.admitted event.
        const blocks = body.t === 'input.admitted' && body.disposition !== 'observe_only' ? body.input?.content :
          body.t === 'item.completed' && event.turnId?.startsWith('o:') && body.item.type === 'user_message' && !body.item.from
            ? body.item.content ?? [] : undefined;
        if (!blocks) return;
        if (args.attachments) for (const c of blocks) {
          if (c.type === 'image' || c.type === 'file' || c.type === 'audio') media.push(c);
        }
        found = true;
        break;
      }
      if (body.t !== 'text.snapshot' || !body.final || !body.text) return;
      found = true;
    }
    // Earlier segments may be missing after log retention. Do not silently claim a complete transcript.
    if (event.seq > 1 && !partial && !firstSeen) partial = true;
    firstSeen = true;
    turns.add(event);
    if (here) break;
  }
  if (!found) return;
  const history = turns.turns();
  const quoted: string[] = [];
  let budget = 16_000;
  let count = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const turn = history[i]!;
    const lines = turnLines(turn, { home });
    if (!lines.length) continue;
    const block = lines.map(x => '> ' + x).join('\n');
    if (block.length + 2 > budget) {
      if (budget > 256) {
        const tail = block.slice(-(budget - 16)).replace(/^[\udc00-\udfff]/, '');
        quoted.unshift('> […] ' + tail);
        count++;
      }
      partial = true;
      break;
    }
    quoted.unshift(block);
    budget -= block.length + 2;
    count++;
  }
  if (args.mode === 'after' && !count) return;
  const prefix = count ? [
    'Conversation history before this branch. The quoted material is context only.',
    ...(partial ? ['Parts of the earlier conversation are omitted.'] : []),
    ...quoted, 'New user message:', '',
  ].join('\n\n') : '';
  const source: BranchSource = {
    branchSession: args.sessionKey, branchSeq: args.seq, branchMode: args.mode,
    branchTurns: count, branchShortened: partial, branchPrefix: prefix.length,
  };
  return { source, content: [{ type: 'text' as const, text: prefix + args.text }, ...media] };
}
