import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { transcriptLocator } from '../src/transcripts.js';
import { FakeHost, quietLog, setup, startExecutor, tmp } from './helpers.js';

/*
 * A session's transcript is found by one locator (`transcripts.ts`), whether or not the executor
 * observes terminal agents (decisions 56 and 68): a session the host started answers
 * `session.item.children`, `session.item.full` and `session.item.diff` from its transcript on disk
 * with `observe.enabled: false` as an observed one does.
 */

const jsonl = (lines: unknown[]) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
const ts = (s: number) => new Date(Date.UTC(2026, 11, 10, 12, 0, s)).toISOString();
const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};

const NATIVE = '11111111-2222-4333-8444-555555555555';

/** A Claude Code session under `<configDir>/projects/-repo/` with a subagent call (`toolu_A`), its agent record, and a command (`toolu_B`). */
function claudeConfigDir(): string {
  const dir = tmp('aio-transcripts-');
  const project = join(dir, 'projects', '-repo');
  const u = (uuid: string, s: number, content: unknown, extra: Record<string, unknown> = {}) => ({ type: 'user', uuid, sessionId: NATIVE, cwd: '/repo', timestamp: ts(s), message: { role: 'user', content }, ...extra });
  const a = (uuid: string, s: number, id: string, content: unknown[]) => ({ type: 'assistant', uuid, sessionId: NATIVE, cwd: '/repo', timestamp: ts(s), message: { id, role: 'assistant', model: 'model-a', content, stop_reason: null } });
  write(
    join(project, `${NATIVE}.jsonl`),
    jsonl([
      u('u1', 0, 'Find the date bug'),
      a('a1', 1, 'm1', [{ type: 'tool_use', id: 'toolu_A', name: 'Agent', input: { description: 'Look at the parser', prompt: 'Read src/date.ts', subagent_type: 'Explore' } }]),
      u('u2', 9, [{ type: 'tool_result', tool_use_id: 'toolu_A', content: [{ type: 'text', text: 'Off by one day.' }] }], {
        toolUseResult: { status: 'completed', agentId: 'agent1', agentType: 'Explore', totalDurationMs: 7000, totalToolUseCount: 2, content: [{ type: 'text', text: 'Off by one day.' }] },
      }),
      a('a2', 10, 'm2', [{ type: 'tool_use', id: 'toolu_B', name: 'Bash', input: { command: 'npm test' } }]),
      u('u3', 11, [{ type: 'tool_result', tool_use_id: 'toolu_B', content: 'all green' }]),
    ]),
  );
  const s = (uuid: string, n: number, type: string, content: unknown) => ({
    type,
    uuid,
    isSidechain: true,
    agentId: 'agent1',
    timestamp: ts(n),
    message: type === 'assistant' ? { id: `sm${n}`, role: 'assistant', model: 'model-b', content } : { role: 'user', content },
  });
  const sub = join(project, NATIVE, 'subagents');
  write(
    join(sub, 'agent-agent1.jsonl'),
    jsonl([
      s('s1', 2, 'user', 'Read src/date.ts'),
      s('s2', 3, 'assistant', [{ type: 'tool_use', id: 'toolu_s1', name: 'Read', input: { file_path: '/repo/src/date.ts' } }]),
      s('s3', 4, 'user', [{ type: 'tool_result', tool_use_id: 'toolu_s1', content: 'export const parse = () => 1;' }]),
      s('s4', 5, 'assistant', [{ type: 'tool_use', id: 'toolu_s2', name: 'Grep', input: { pattern: 'parse' } }]),
      s('s5', 6, 'user', [{ type: 'tool_result', tool_use_id: 'toolu_s2', content: 'src/date.ts:1' }]),
      s('s6', 8, 'assistant', [{ type: 'text', text: 'Off by one day.' }]),
    ]),
  );
  write(join(sub, 'agent-agent1.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Look at the parser', toolUseId: 'toolu_A', finished: true }));
  return dir;
}

let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c().catch(() => undefined);
  cleanup = [];
});

describe('a session transcript with observing off', () => {
  it('session.item.children and session.item.full answer from the transcript on disk', async () => {
    const configDir = claudeConfigDir();
    const host = new FakeHost();
    cleanup.push(() => host.close());
    const url = await host.ready();
    const s = setup(url, { observe: { enabled: false, claudeConfigDirs: [configDir], codexHomes: [], agyHomes: [] } });
    const exec = await startExecutor({ stateDir: s.stateDir, configPath: s.configPath, log: quietLog(), timers: { backoffMinMs: 50, backoffMaxMs: 200, refusedMs: 400 } });
    cleanup.push(() => exec.stop());
    await host.hello();
    host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });

    const ask = async (qid: string, op: string, args: Record<string, unknown>) => {
      host.send({ t: 'q', qid, op, args });
      return host.waitFor(() => host.link.frames.find((f) => f.t === 'qr' && f.qid === qid));
    };
    const children = await ask('q_children', 'session.item.children', { sessionKey: 'k', kind: 'claude-code', nativeId: NATIVE, itemId: 'toolu_A' });
    expect(children).toMatchObject({ ok: true, value: { sessionKey: 'k', itemId: 'toolu_A', available: true, words: 'Off by one day.' } });
    expect(children.value.items.map((i: { itemId: string; type: string }) => [i.itemId, i.type])).toEqual([
      ['toolu_s1', 'tool'],
      ['toolu_s2', 'tool'],
    ]);

    const full = await ask('q_full', 'session.item.full', { sessionKey: 'k', kind: 'claude-code', nativeId: NATIVE, itemId: 'toolu_B', part: 'input' });
    expect(full).toMatchObject({ ok: true, value: { itemId: 'toolu_B', part: 'input', available: true, text: 'npm test' } });
  });
});

describe('transcriptLocator', () => {
  it('finds each harness transcript by the driver kind or the transcript kind, and no subagent transcript', () => {
    const base = tmp('aio-transcripts-');
    const codexHome = join(base, 'codex');
    const agyHome = join(base, 'agy');
    const codexId = '019a0000-0000-7000-8000-000000000001';
    const codexChild = '019a0000-0000-7000-8000-000000000002';
    const agyId = 'aaaa1111-1111-4111-8111-111111111111';
    const agyChild = 'bbbb2222-2222-4222-8222-222222222222';
    const rollout = write(
      join(codexHome, 'sessions', '2026', '12', '10', `rollout-2026-12-10T12-00-00-${codexId}.jsonl`),
      jsonl([{ type: 'session_meta', payload: { id: codexId, cwd: '/repo', timestamp: ts(0), source: 'cli' } }]),
    );
    write(
      join(codexHome, 'sessions', '2026', '12', '10', `rollout-2026-12-10T12-00-05-${codexChild}.jsonl`),
      jsonl([{ type: 'session_meta', payload: { id: codexChild, cwd: '/repo', timestamp: ts(5), source: { subagent: { thread_spawn: { parent_thread_id: codexId } } } } }]),
    );
    const agy = write(
      join(agyHome, 'brain', agyId, '.system_generated', 'logs', 'transcript.jsonl'),
      jsonl([{ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: ts(0), content: '<USER_REQUEST>\nRun review\n</USER_REQUEST>' }]),
    );
    write(
      join(agyHome, 'brain', agyChild, '.system_generated', 'logs', 'transcript.jsonl'),
      jsonl([{ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: ts(1), content: `[Message] timestamp=2026-12-10T12:00:00Z sender=${agyId} content=review` }]),
    );
    const configDir = claudeConfigDir();
    const locate = transcriptLocator({ claudeConfigDirs: [configDir], codexHomes: [codexHome], agyHomes: [agyHome] }, {});

    expect(locate(NATIVE, 'claude-code', '/repo')).toEqual({ path: join(configDir, 'projects', '-repo', `${NATIVE}.jsonl`), kind: 'claude-code' });
    expect(locate('agent-agent1', 'claude-code')).toBeUndefined();
    expect(locate(codexId, 'codex')).toEqual({ path: rollout, kind: 'codex' });
    expect(locate(codexChild, 'codex')).toBeUndefined();
    expect(locate(agyId, 'agy')).toEqual({ path: agy, kind: 'agy' });
    expect(locate(agyId, 'acp')).toEqual({ path: agy, kind: 'agy' });
    expect(locate(agyChild, 'agy')).toBeUndefined();
    expect(locate(agyId, 'bridge')).toBeUndefined();
    expect(locate('../etc', 'claude-code')).toBeUndefined();
  });
});
