import { describe, expect, it } from 'vitest';
import { check, EXEC_HOST_FEATURES, ExecEv, type HarnessEvent } from '@agents-io/protocol';
import { evFrame } from '../src/bindings.js';
import { Journal } from '../src/journal.js';
import { TaskReceipts } from '../src/task-receipts.js';
import { bid, run, tmp } from './helpers.js';

const binding = { esid: 'e_' + 'f'.repeat(26), gen: 1, bid: bid('e') };
const itemId = 'n:turn:call';
const turnId = 'o:session:event';
const event = { ts: 1, turnId, durability: 'durable', level: 'detail', audience: 'commentary' } as const;
const end: HarnessEvent = { ...event, body: { t: 'turn.completed', turnId, status: 'completed' } };
const command = (state: 'running' | 'completed', jobId = 'sh_123'): HarnessEvent => ({
  ...event, itemId, body: { t: 'item.completed', item: {
    itemId, type: 'command', title: 'Command', status: 'completed', execution: { jobId, background: true, run: state },
  } },
});

describe('background task receipts', () => {
  it('keeps one pair of journal cursors through compaction and replay, negotiated on send', () => {
    const tracker = new TaskReceipts();
    const dir = tmp();
    const j = Journal.open(dir);
    j.append({ k: 'bind', ...binding, he: 1, harness: 'fake', open: { harness: 'fake', run } });
    for (const [i, e] of [command('running'), end, command('completed')].entries()) {
      const x = i + 1;
      const task = tracker.observe(binding, x, e);
      j.append({ ...binding, k: 'ev', x, e, cls: 'A', ...(task ? { task } : {}) });
    }
    expect(tracker.observe(binding, 4, command('completed'))).toBeUndefined();
    j.append({ k: 'ack', bid: binding.bid, x: 2 });
    j.compact();
    j.close();
    const reopened = Journal.open(dir);
    try {
      const entries = reopened.bindings.get(binding.bid)!.events;
      expect(entries).toHaveLength(1);
      const frame = evFrame(entries[0]!, new Set([EXEC_HOST_FEATURES.taskReceipt]));
      expect(check(ExecEv, frame)).toBe(true);
      expect(frame.task).toEqual({ launchX: 1, endX: 2 });
      expect(evFrame(entries[0]!, new Set())).not.toHaveProperty('task');
    } finally {
      reopened.close();
    }
  });
  it.each(['rebound', 'generation', 'reused', 'failed', 'duplicate', 'other job', 'early'])('drops a receipt for %s', why => {
    const tracker = new TaskReceipts();
    tracker.observe(binding, 1, command('running'));
    if (why === 'failed') tracker.observe(binding, 2, { ...end, body: { t: 'turn.completed', turnId, status: 'failed' } });
    else if (why !== 'early') tracker.observe(binding, 2, end);
    if (why === 'reused') tracker.observe(binding, 3, { ...command('running'), turnId: 'o:other' });
    if (why === 'duplicate') tracker.observe(binding, 3, end);
    const live = { ...binding, ...(why === 'rebound' ? { esid: 'e_' + 'b'.repeat(26) } : {}), ...(why === 'generation' ? { gen: 2 } : {}) };
    expect(tracker.observe(live, 4, command('completed', why === 'other job' ? 'sh_2' : 'sh_123'))).toBeUndefined();
  });
});
