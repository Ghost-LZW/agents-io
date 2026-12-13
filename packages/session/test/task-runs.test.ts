import { describe, it, expect } from 'vitest';
import type { ItemSummary } from '@agents-io/protocol';
import { MemorySessionLog, SqliteSessionLog, taskCounts, taskSnapshot } from '../src/index.js';
import { draft, RUN } from './helpers.js';

function agent(itemId: string, agentId: string, agentType = 'worker'): ItemSummary {
  return { itemId, type: 'subagent', title: 'private title', status: 'completed', detail: {
    kind: 'subagent', agentType, agentId, background: true, run: 'running', prompt: { text: 'private prompt' },
  } };
}

describe.each([MemorySessionLog, SqliteSessionLog])('task runs in %s', Log => {
  it('coalesces a spawn with interim native activity for the same thread and keeps its early completion', () => {
    const log = new Log();
    const opened: ItemSummary = { ...agent('call', 'a'), status: 'running', detail: { kind: 'subagent', background: true, run: 'running' } };
    log.append('s', draft({ t: 'item.started', item: opened }));
    log.append('s', draft({ t: 'item.completed', item: agent('activity', 'a') }));
    log.append('s', draft({ t: 'item.completed', item: { ...agent('closed', 'a'), detail: { kind: 'subagent', updates: [{ agentId: 'a', state: 'exited' }] } } }));
    log.append('s', draft({ t: 'item.completed', item: agent('call', 'a') }));
    const runs = log.snapshot('s').taskRuns!;
    expect(runs.items).toMatchObject([{ taskId: 'call', state: 'exited', agentId: 'a' }]);
    expect(taskCounts(runs).running).toBe(0);
    if (log instanceof SqliteSessionLog) log.close();
  });

  it('distinguishes detached work from a live call and a command, then closes only the matching run', () => {
    const log = new Log();
    const snapshot = () => log.snapshot('s');
    const counts = () => taskCounts(snapshot().taskRuns!);
    expect(snapshot().taskRuns).toBeUndefined();
    log.append('s', draft({ t: 'turn.started', turnId: 't', inputIds: [], replyRoute: null, run: RUN }));
    log.append('s', draft({ t: 'item.started', item: { ...agent('fg', 'id'), status: 'running' } }));
    const launch = agent('w', 'workflow-1', 'workflow');
    log.append('s', draft({ t: 'item.completed', item: launch }, { turnId: 't' }));
    log.append('s', draft({ t: 'item.completed', item: launch }, { turnId: 't' }));
    const command: ItemSummary = { itemId: 'job', type: 'command', title: 'private shell', status: 'completed',
      execution: { background: true, jobId: 'job-x', run: 'running' } };
    log.append('s', draft({ t: 'item.completed', item: command }));
    expect(counts()).toMatchObject({ running: 3, awaited: 1, workflow: 1, command: 1, subagent: 1 });
    log.append('s', draft({ t: 'turn.completed', turnId: 't', status: 'interrupted' }));
    expect(counts()).toMatchObject({ running: 2, awaited: 1, subagent: 0 });
    log.append('s', draft({ t: 'item.completed', item: { ...command, execution: { ...command.execution, run: 'completed', exitCode: 0 } } }));
    expect(counts()).toMatchObject({ running: 1, command: 0, awaited: 1 });
    log.append('s', draft({ t: 'item.completed', item: { ...launch, detail: { kind: 'subagent', agentType: 'workflow', agentId: 'workflow-1', background: true, run: 'completed' } } }, { turnId: 't' }));
    const result = taskSnapshot(snapshot());
    expect(counts()).toMatchObject({ running: 0, awaited: 0, revision: result.head });
    expect(result.tasks.map(t => [t.itemId, t.state])).toEqual([['w', 'exited'], ['job', 'exited'], ['fg', 'killed']]);
    expect(JSON.stringify(result)).not.toContain('private');
    if (log instanceof SqliteSessionLog) log.close();
  });

  it('uses native identities for waits and resumes without counting the control call or an unrelated child', () => {
    const log = new Log();
    const update = (item: ItemSummary, ts = 1) => log.append('s', draft({ t: 'item.completed', item }, { ts }));
    const items = () => taskSnapshot(log.snapshot('s')).tasks;
    const control = (updates: { agentId: string; state: 'failed' | 'exited' | 'running' }[]) =>
      update({ ...agent('control', 'not-a-run'), detail: { kind: 'subagent', updates } }, 9);
    update(agent('spawnA', 'a'));
    update(agent('activity', 'a'));
    update(agent('spawnB', 'b'));
    control([{ agentId: 'a', state: 'exited' }, { agentId: 'b', state: 'failed' }, { agentId: 'unseen', state: 'running' }]);
    expect(items()).toHaveLength(2);
    expect(items().map(t => t.state).sort()).toEqual(['exited', 'failed']);
    control([{ agentId: 'a', state: 'running' }]);
    expect(items().find(t => t.agentId === 'a')).toMatchObject({ taskId: 'spawnA', state: 'running', startedAt: 9 });
    expect(items().find(t => t.agentId === 'a')).not.toHaveProperty('endedAt');
    log.append('s', draft({ t: 'notice', code: 'session_ended', message: 'closed' }));
    expect(items().find(t => t.agentId === 'a')?.state).toBe('lost');
    if (log instanceof SqliteSessionLog) log.close();
  });

  it('does not expose non-participant, debug or nested items, or guess background from a title', () => {
    const log = new Log();
    const event = { t: 'item.completed' as const, item: agent('a', 'id') };
    log.append('s', draft(event, { parentItemId: 'parent' }));
    log.append('s', draft(event, { visibility: 'internal' }));
    log.append('s', draft(event, { level: 'debug' }));
    log.append('s', draft({ t: 'item.completed', item: { itemId: 'foo', type: 'command', title: 'launched task', status: 'completed' } }));
    expect(log.snapshot('s').taskRuns).toBeUndefined();
    if (log instanceof SqliteSessionLog) log.close();
  });
});
