import { describe, it, expect } from 'vitest';
import { AgyTranscriptParser } from '../../src/observe/parse-agy.js';
import { onceKey } from '../../src/observe/parse-claude.js';

const planner = {
  step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
    { name: 'run_workflow', args: { Description: 'Build' } },
    { name: 'invoke_subagent', args: { Role: 'reviewer' } },
    { name: 'run_command', args: { command_line: 'echo test' } },
  ],
};
const start = (step: number) => ({
  step_index: step, type: 'GENERIC', status: 'RUNNING', created_at: '2026-01-01T10:00:00Z',
  content: 'Created At: 2026-01-01T10:00:00Z\nTool is running as a background task with task id: session/task-' + step +
    (step === 3 ? '\nSubagent conversationId: child-3' : ''),
});
const notice = (content: string, sender = 'system') => ({
  type: 'SYSTEM_MESSAGE', source: 'SYSTEM', created_at: '2026-01-01T10:01:00Z',
  content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T10:01:00Z sender=' + sender + ' priority=HIGH content=' + content + '\n</SYSTEM_MESSAGE>',
});
const parser = () => new AgyTranscriptParser({ fileKey: 'sample01' });

describe('Antigravity background transcript lifecycle', () => {
  it('releases an async launch and matches late results by step, task and child across turns', () => {
    const p = parser();
    p.line({ step_index: 0, type: 'USER_INPUT', content: 'start' });
    const first = p.turnId;
    p.line(planner);
    const started = [4, 2, 3].flatMap(i => p.line(start(i)));
    expect(started.map(e => e.body)).toMatchObject([
      { item: { type: 'command', inputSummary: 'echo test', execution: { run: 'running', jobId: 'session/task-4', background: true } } },
      { item: { type: 'subagent', detail: { run: 'running', agentType: 'workflow', background: true } } },
      { item: { type: 'subagent', detail: { run: 'running', agentId: 'child-3', background: true } } },
    ]);
    expect(p.line(start(2))).toEqual([]);
    p.line({ step_index: 5, type: 'PLANNER_RESPONSE', content: 'launched', status: 'DONE' });
    expect(p.turnOpen).toBe(false);
    const child = p.line(notice('Subagent child-3 has gone idle.'));
    expect(child).toMatchObject([{ turnId: first, itemId: started[2]!.itemId, body: { item: { detail: { run: 'completed', stats: { durationMs: 60000 } } } } }]);
    expect(p.turnOpen).toBe(false);
    p.line({ step_index: 6, type: 'USER_INPUT', content: 'another request' });
    const second = p.turnId;
    const done = p.line({ ...start(4), updated_at: '2026-01-01T10:00:42Z', status: 'DONE', content: 'test', exit_code: 0 });
    expect(done).toMatchObject([{ turnId: first, itemId: started[0]!.itemId, body: { item: { execution: { run: 'completed', exitCode: 0, durationMs: 42000 } } } }]);
    expect(onceKey(done[0]!)).not.toBe(onceKey(started[0]!));
    expect(p.line(notice('Task id "session/task-4" finished with result: test'))).toEqual([]);
    const failed = p.line(notice('Task id "session/task-2" failed.'));
    expect(failed).toMatchObject([{ turnId: first, itemId: started[1]!.itemId, body: { item: { status: 'failed', detail: { run: 'failed' } } } }]);
    expect(p.turnId).toBe(second);
  });

  it('resumes from the bounded primer without emitting historical prompts or settling jobs from quoted text', () => {
    const p = parser();
    [planner, start(2), start(3), start(4)].forEach(v => p.prime(v));
    expect(p.line(notice('Task id "session/task-2" finished', 'other'))).toEqual([]);
    expect(p.line(notice('Quoted: Task id "session/task-4" finished'))).toEqual([]);
    expect(p.line(notice('Task id "session/task-2" is still running'))).toEqual([]);
    expect(p.line(notice('Task id "other/task-2" was canceled.'))).toEqual([]);
    expect(p.line(notice('Task id "session/task-2" was canceled.'))).toMatchObject([{ body: { item: { detail: { run: 'killed' } } } }]);
    expect(p.line(notice('[Notice] All your background tasks have been stopped due to server restart.'))).toHaveLength(1);
    expect(p.line(notice('[Notice] All your subagents and background tasks have been stopped due to server restart.'))).toHaveLength(1);
    expect(p.turnOpen).toBe(false);
  });

  it('keeps a regular running tool open without a native background marker', () => {
    const p = parser();
    p.line(planner);
    expect(p.line({ ...start(2), content: 'working' })).toEqual([]);
    expect(p.line({ ...start(2), status: 'DONE', content: 'ok' })[0]?.body).toMatchObject({ item: { status: 'completed' } });
    expect(p.line(notice('Task id "session/task-2" finished'))).toEqual([]);
  });
});
