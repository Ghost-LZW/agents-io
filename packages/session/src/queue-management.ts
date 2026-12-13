import { randomUUID } from 'node:crypto';
import type { InputRecord, QueueAction, QueueResult } from '@agents-io/protocol';

export interface QueueEntry {
  input: InputRecord;
  attempts: number;
  at?: number;
  paused?: boolean;
  edit?: { lease?: string; until: number };
}

export const EDIT_MS = 120_000;
export const held = (q: QueueEntry) => !!q.paused || !!q.edit;
const idOf = (e: QueueEntry) => e.input.inputId;
const words = (input: InputRecord) => input.content.flatMap(c => c.type === 'text' ? c.text : []).join('');

/** Move just the named entries. Other senders keep their exact positions. */
export function inQueueOrder(ids: string[], order: string[]) {
  const known = new Set(ids);
  const moved = [...new Set(order.filter(id => known.has(id)))];
  const selected = new Set(moved);
  let n = 0;
  return ids.map(id => selected.has(id) ? moved[n++]! : id);
}

export function queueChange(items: QueueEntry[]) {
  return { order: items.map(idOf), paused: items.filter(q => q.paused).map(idOf),
    editing: items.flatMap(q => q.edit ? [{ inputId: idOf(q), until: q.edit.until }] : []) };
}

type Plan = { result: QueueResult; next?: QueueEntry[]; replacement?: InputRecord };
const denied = (status: QueueResult['status']): Plan => ({ result: { status } });

/** Called in the lane's serial chain. Plan first. The caller commits the record and its
 * new order together, then replaces memory, so a failed write never changes delivery. */
export async function planQueue(queue: QueueEntry[], request: QueueAction,
  authorize: (input: InputRecord, changed: boolean) => Promise<boolean>): Promise<Plan> {
  const all = queue.map(idOf);
  if (request.action === 'list') {
    const items: QueueResult['items'] = [];
    for (const q of queue) if (await authorize(q.input, false)) items.push({
      inputId: idOf(q), ...(q.paused ? { paused: true } : {}), ...(q.edit ? { editingUntil: q.edit.until } : {}),
    });
    return { result: { status: 'ok', items } };
  }
  const ids = 'inputIds' in request ? request.inputIds : [request.inputId];
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) return denied('invalid');
  const wanted = new Set(ids);
  const selected = queue.filter(e => wanted.has(idOf(e)));
  if (selected.length !== ids.length) return denied('gone');
  for (const q of selected) if (!await authorize(q.input, false)) return denied('gone');
  const result: QueueResult = { status: 'ok' };
  if (request.action === 'order') {
    if (!Array.isArray(request.previous) || request.previous.length !== ids.length || selected.some((q, i) => request.previous[i] !== idOf(q)))
      return denied('conflict');
    const map = new Map(queue.map(q => [idOf(q), q]));
    return { result, next: inQueueOrder(all, ids).map(id => map.get(id)!) };
  }
  if (request.action === 'pause' || request.action === 'resume') {
    return { result, next: queue.map(q => wanted.has(idOf(q)) ? { ...q, paused: request.action === 'pause' } : q) };
  }
  const before = selected[0]!;
  const entry = { ...before };
  const now = Date.now();
  let replacement: InputRecord | undefined;
  if (request.action === 'begin') {
    if (entry.edit?.lease && entry.edit.until > now) return denied('locked');
    result.text = words(entry.input);
    result.lease = randomUUID();
    result.until = now + EDIT_MS;
    entry.edit = { lease: result.lease, until: result.until };
  } else if ('lease' in request) {
    if (!entry.edit || !request.lease || request.lease !== entry.edit.lease || entry.edit.until <= now) return denied('conflict');
    if (request.action === 'renew') {
      result.until = now + EDIT_MS;
      entry.edit = { ...entry.edit, until: result.until };
    } else {
      if (request.action === 'save') {
        if (typeof request.text !== 'string') return denied('invalid');
        const rest = entry.input.content.filter(c => c.type !== 'text');
        if (!request.text.trim() && !rest.length) return denied('invalid');
        replacement = { ...entry.input, content: request.text.trim() ? [{ type: 'text', text: request.text }, ...rest] : rest };
        if (!await authorize(replacement, true)) return denied('gone');
        if (entry.edit.until <= Date.now()) return denied('conflict');
        entry.input = replacement;
      } else if (request.action !== 'release') return denied('invalid');
      delete entry.edit;
    }
  } else return denied('invalid');
  return { result, next: queue.map(q => q === before ? entry : q), replacement };
}
