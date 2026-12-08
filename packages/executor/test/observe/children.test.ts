import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claudePastSessions } from '@agents-io/harness-claude-code';
import { codexPastSessions } from '@agents-io/harness-codex';
import { ExecObserved, errors } from '@agents-io/protocol';
import { agyTranscriptMeta, ancestry, codexRolloutMeta, Discovery, isClaudeSubagentPath, parsePs } from '../../src/observe/discover.js';
import type { HerdrExec } from '../../src/observe/herdr.js';
import { Observer } from '../../src/observe/observer.js';
import { claudeDir, psText, tmp, type FakeProc } from './helpers.js';

const T = 1_796_000_000;
const CWD = '/workspace/demo-app';
const cleanup: string[] = [];

function workDir(): string {
  const d = tmp();
  cleanup.push(d);
  return d;
}

afterEach(() => {
  for (const d of cleanup.splice(0)) rmSync(d, { recursive: true, force: true });
});

function writeJsonl(path: string, lines: readonly unknown[], mtimeSec?: number): string {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  if (mtimeSec !== undefined) utimesSync(path, mtimeSec, mtimeSec);
  return path;
}

function fakeHerdrExec(o: {
  agents: Array<{ paneId: string; shellPid: number; agent: string; status?: string; cwd?: string; session?: { kind: 'id' | 'path'; value: string; agent?: string } }>;
}): HerdrExec {
  return async (_path, args) => {
    const cmd = args.slice(0, 2).join(' ');
    if (cmd === 'session list') {
      return JSON.stringify({ sessions: [{ name: 'default', default: true, running: true, session_dir: '/tmp/herdr', socket_path: '/tmp/herdr/sock' }] });
    }
    if (cmd === 'agent list') {
      return JSON.stringify({
        id: 'cli:1',
        result: {
          type: 'agent_list',
          agents: o.agents.map((a) => ({
            pane_id: a.paneId,
            terminal_id: `term-${a.paneId}`,
            workspace_id: 'ws-1',
            tab_id: `tab-${a.paneId}`,
            revision: 1,
            agent: a.agent,
            agent_status: a.status ?? 'working',
            cwd: a.cwd ?? CWD,
            foreground_cwd: a.cwd ?? CWD,
            focused: false,
            state_change_seq: 1,
            completion_seq: 0,
            ...(a.session ? { agent_session: { agent: a.session.agent ?? a.agent, kind: a.session.kind, value: a.session.value, source: 'integration' } } : {}),
          })),
        },
      });
    }
    if (cmd === 'pane list') {
      return JSON.stringify({
        id: 'cli:1',
        result: {
          type: 'pane_list',
          panes: o.agents.map((a) => ({ pane_id: a.paneId, workspace_id: 'ws-1', tab_id: `tab-${a.paneId}`, cwd: a.cwd ?? CWD })),
        },
      });
    }
    if (cmd === 'pane process-info') {
      const paneIdx = args.indexOf('--pane');
      const paneId = paneIdx >= 0 ? args[paneIdx + 1] : undefined;
      const hit = o.agents.find((a) => a.paneId === paneId);
      if (!hit) return undefined;
      return JSON.stringify({
        id: 'cli:1',
        result: { type: 'pane_process_info', process_info: { pane_id: hit.paneId, shell_pid: hit.shellPid, foreground_process_group_id: hit.shellPid } },
      });
    }
    return undefined;
  };
}

describe('harness-spawned subagents are children, never standalone agents (EX-9)', () => {
  it('ancestry walks full ancestor chain so shell-wrapped child harness processes are never listed as root agents #EX-9', async () => {
    const base = workDir();
    const claude = claudeDir(base);
    const parentId = '11111111-1111-4111-8111-111111111111';
    const childId = '22222222-2222-4222-8222-222222222222';
    claude.transcript(CWD, parentId, [{ type: 'user', message: { content: 'root task' }, cwd: CWD }], { mtimeSec: T + 10 });
    claude.transcript(CWD, childId, [{ type: 'user', message: { content: 'nested task' }, cwd: CWD }], { mtimeSec: T + 12 });
    claude.registry(200, { sessionId: parentId, cwd: CWD, procStartSec: T + 1 });
    claude.registry(202, { sessionId: childId, cwd: CWD, procStartSec: T + 5 });

    const procs: FakeProc[] = [
      { pid: 100, ppid: 1, tty: null, startSec: T - 50, command: 'herdr' },
      { pid: 101, ppid: 100, tty: 'ttys001', startSec: T - 10, command: '-zsh' },
      { pid: 200, ppid: 101, tty: 'ttys001', startSec: T + 1, command: 'claude' },
      // Shell-wrapped child harness process (claude -> sh -> node claude)
      { pid: 201, ppid: 200, tty: 'ttys001', startSec: T + 4, command: 'sh -c claude' },
      { pid: 202, ppid: 201, tty: 'ttys001', startSec: T + 5, command: 'claude --resume ' + childId },
      // Shell-wrapped agy workflow worker (agy -> bash -> agy)
      { pid: 300, ppid: 101, tty: 'ttys002', startSec: T + 1, command: 'agy' },
      { pid: 301, ppid: 300, tty: 'ttys002', startSec: T + 3, command: 'bash -c agy' },
      { pid: 302, ppid: 301, tty: 'ttys002', startSec: T + 4, command: 'agy' },
    ];
    const rows = parsePs(psText(procs));
    const byPid = new Map(rows.map((r) => [r.pid, r]));

    expect(ancestry(byPid.get(200)!, byPid).parentSame).toBe(false);
    expect(ancestry(byPid.get(202)!, byPid)).toMatchObject({ parentSame: true, parentHarnessPid: 200 });
    expect(ancestry(byPid.get(302)!, byPid)).toMatchObject({ parentSame: true, parentHarnessPid: 300 });

    const d = new Discovery({
      claudeConfigDirs: [claude.dir],
      codexHomes: [],
      agyHomes: [],
      ps: () => psText(procs),
      uid: 501,
      herdr: 'off',
      now: () => (T + 20) * 1000,
    });
    const list = await d.scan();
    // Only the root claude (pid 200) and root agy (pid 300) are listed; neither shell-wrapped child appears.
    expect(list.map((l) => l.pid)).toEqual([200, 300]);
  });

  it('agy: subagent transcripts with SYSTEM_MESSAGE sender=<parent> or explicit parent metadata are never standalone observed agents, never bound, and attach to parent runningChildren + children #EX-9', async () => {
    const base = workDir();
    const agyHome = join(base, 'agy');
    const parentId = 'aaaa1111-1111-4111-8111-111111111111';
    const childRunningId = 'bbbb2222-2222-4222-8222-222222222222';
    const childDoneId = 'cccc3333-3333-4333-8333-333333333333';
    const childExplicitId = 'dddd4444-4444-4444-8444-444444444444';

    const parentPath = writeJsonl(
      join(agyHome, 'brain', parentId, '.system_generated', 'logs', 'transcript.jsonl'),
      [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date((T + 2) * 1000).toISOString(), content: '<USER_REQUEST>\nRun review\n</USER_REQUEST>' },
      ],
      T + 10,
    );
    const childRunPath = writeJsonl(
      join(agyHome, 'brain', childRunningId, '.system_generated', 'logs', 'transcript.jsonl'),
      [
        {
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          role: 'Code Reviewer',
          created_at: new Date((T + 5) * 1000).toISOString(),
          content: `[Message] timestamp=2026-12-06T12:00:00Z sender=${parentId} priority=MESSAGE_PRIORITY_HIGH content=SECRET PROMPT NEVER LEAKED`,
        },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING', content: 'Checking...' },
      ],
      T + 15,
    );
    const childDonePath = writeJsonl(
      join(agyHome, 'brain', childDoneId, '.system_generated', 'logs', 'transcript.jsonl'),
      [
        {
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: new Date((T + 3) * 1000).toISOString(),
          content: `[Message] timestamp=2026-12-06T12:00:00Z sender=${parentId} content=Another secret prompt`,
        },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Finished.' },
      ],
      T + 12,
    );
    const childExplicitPath = writeJsonl(
      join(agyHome, 'brain', childExplicitId, '.system_generated', 'logs', 'transcript.jsonl'),
      [
        {
          step_index: 0,
          source: 'SUBAGENT',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          parentConversationId: parentId,
          isSubagent: true,
          subagentRole: 'Workflow Worker',
          created_at: new Date((T + 6) * 1000).toISOString(),
          content: 'Worker prompt never exposed on observed wire',
        },
      ],
      T + 16,
    );

    expect(agyTranscriptMeta(parentPath, (T + 10) * 1000, (T + 20) * 1000)?.subagent).toBeUndefined();
    expect(agyTranscriptMeta(childRunPath, (T + 15) * 1000, (T + 20) * 1000)).toMatchObject({ subagent: true, parentId, role: 'Code Reviewer', state: 'running' });
    expect(agyTranscriptMeta(childDonePath, (T + 12) * 1000, (T + 20) * 1000)).toMatchObject({ subagent: true, parentId, state: 'completed' });
    expect(agyTranscriptMeta(childExplicitPath, (T + 16) * 1000, (T + 20) * 1000)).toMatchObject({ subagent: true, parentId, role: 'Workflow Worker', state: 'running' });

    // Even if a stray agy process appears with a pane pointing at the subagent transcript, it is NEVER listed or bound.
    const procs: FakeProc[] = [
      { pid: 100, ppid: 1, tty: null, startSec: T - 50, command: 'herdr' },
      { pid: 101, ppid: 100, tty: 'ttys001', startSec: T - 10, command: '-zsh' },
      { pid: 200, ppid: 101, tty: 'ttys001', startSec: T + 1, command: 'agy' },
      { pid: 102, ppid: 100, tty: 'ttys002', startSec: T - 10, command: '-zsh' },
      { pid: 201, ppid: 102, tty: 'ttys002', startSec: T + 5, command: 'agy' },
    ];
    const herdrExec = fakeHerdrExec({
      agents: [
        { paneId: 'p1', shellPid: 101, agent: 'agy', status: 'working', session: { kind: 'id', value: parentId } },
        { paneId: 'p2', shellPid: 102, agent: 'agy', status: 'working', session: { kind: 'path', value: childRunPath } },
      ],
    });
    const observer = new Observer({
      claudeConfigDirs: [],
      codexHomes: [],
      agyHomes: [agyHome],
      ps: () => psText(procs),
      uid: 501,
      herdrExec,
      now: () => (T + 20) * 1000,
    });

    const list = await observer.scan();
    // Subagent transcript is never returned by findTranscript either.
    expect(observer.discovery.findTranscript(childRunningId, 'agy')).toBeUndefined();
    expect(observer.discovery.findTranscript(parentId, 'agy')).toBe(parentPath);

    // Strictly ONE standalone observed agent (the parent); child process pid 201 is never listed or bound.
    expect(list).toHaveLength(1);
    const parent = list[0]!.entry;
    expect(parent.nativeId).toBe(parentId);
    expect(parent.bound).toBe(true);
    expect(parent.runningChildren).toBe(2);
    expect(parent.children).toEqual([
      { id: childExplicitId, kind: 'subagent', parent: parentId, state: 'running', role: 'Workflow Worker', startedAt: (T + 6) * 1000 },
      { id: childRunningId, kind: 'subagent', parent: parentId, state: 'running', role: 'Code Reviewer', startedAt: (T + 5) * 1000 },
      { id: childDoneId, kind: 'subagent', parent: parentId, state: 'completed', startedAt: (T + 3) * 1000 },
    ]);

    // OV-8: wire entry validates against ExecObserved schema and contains zero prompt content.
    const wire = observer.entries();
    expect(wire).toHaveLength(1);
    expect(errors(ExecObserved, wire[0])).toEqual([]);
    expect(JSON.stringify(wire)).not.toContain('SECRET PROMPT');
    expect(JSON.stringify(wire)).not.toContain('Worker prompt');
  });

  it('claude-code: /subagents/agent-*.jsonl and legacy isSidechain sidechains are never standalone observed agents or bound, attach to parent runningChildren + children, and pastSessions respects includeChildren #EX-9', async () => {
    const base = workDir();
    const claude = claudeDir(base);
    const parentId = '33333333-3333-4333-8333-333333333333';
    const nestedChildId = 'agent-nested01';
    const legacyChildId = 'agent-legacy02';

    const parentPath = claude.transcript(
      CWD,
      parentId,
      [
        { type: 'user', sessionId: parentId, cwd: CWD, timestamp: new Date((T + 2) * 1000).toISOString(), message: { content: 'Inspect repo' } },
        { type: 'assistant', sessionId: parentId, cwd: CWD, timestamp: new Date((T + 3) * 1000).toISOString(), message: { model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'Working' }] } },
      ],
      { mtimeSec: T + 10 },
    );
    const projectSlugDir = join(claude.dir, 'projects', CWD.replace(/[^A-Za-z0-9-]/g, '-'));
    // Nested `<project>/<parentId>/subagents/agent-*.jsonl` (running: last line is tool_use)
    const nestedPath = writeJsonl(
      join(projectSlugDir, parentId, 'subagents', `${nestedChildId}.jsonl`),
      [
        { type: 'user', isSidechain: true, sessionId: parentId, subagent_type: 'Explore', cwd: CWD, timestamp: new Date((T + 5) * 1000).toISOString(), message: { content: 'PRIVATE SUBAGENT TASK' } },
        { type: 'assistant', isSidechain: true, sessionId: parentId, cwd: CWD, timestamp: new Date((T + 6) * 1000).toISOString(), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu1', name: 'Read' }] } },
      ],
      T + 15,
    );
    // Legacy top-level `agent-*.jsonl` sidechain (completed: end_turn)
    const legacyPath = writeJsonl(
      join(projectSlugDir, `${legacyChildId}.jsonl`),
      [
        { type: 'user', isSidechain: true, sessionId: parentId, cwd: CWD, timestamp: new Date((T + 4) * 1000).toISOString(), message: { content: 'Legacy check' } },
        { type: 'assistant', isSidechain: true, sessionId: parentId, cwd: CWD, timestamp: new Date((T + 7) * 1000).toISOString(), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done' }] } },
      ],
      T + 11,
    );

    expect(isClaudeSubagentPath(nestedPath)).toBe(true);
    expect(isClaudeSubagentPath(legacyPath)).toBe(true);
    expect(isClaudeSubagentPath(parentPath)).toBe(false);

    claude.registry(200, { sessionId: parentId, cwd: CWD, procStartSec: T + 1, status: 'busy' });
    // Even if a stray Claude registry entry pointed at a subagent id, it is rejected & hidden.
    claude.registry(201, { sessionId: nestedChildId, cwd: CWD, procStartSec: T + 5, status: 'busy' });

    const procs: FakeProc[] = [
      { pid: 100, ppid: 1, tty: null, startSec: T - 50, command: 'herdr' },
      { pid: 101, ppid: 100, tty: 'ttys001', startSec: T - 10, command: '-zsh' },
      { pid: 200, ppid: 101, tty: 'ttys001', startSec: T + 1, command: 'claude' },
      { pid: 201, ppid: 101, tty: 'ttys002', startSec: T + 5, command: 'claude' },
    ];

    const observer = new Observer({
      claudeConfigDirs: [claude.dir],
      codexHomes: [],
      agyHomes: [],
      ps: () => psText(procs),
      uid: 501,
      herdr: 'off',
      now: () => (T + 20) * 1000,
    });
    const list = await observer.scan();

    expect(observer.discovery.findTranscript(nestedChildId, 'claude-code')).toBeUndefined();
    expect(observer.discovery.findTranscript(legacyChildId, 'claude-code')).toBeUndefined();
    expect(observer.discovery.findTranscript(parentId, 'claude-code')).toBe(parentPath);

    expect(list).toHaveLength(1);
    const parent = list[0]!.entry;
    expect(parent.nativeId).toBe(parentId);
    expect(parent.bound).toBe(true);
    expect(parent.runningChildren).toBe(1);
    expect(parent.children).toEqual([
      { id: nestedChildId, kind: 'subagent', parent: parentId, state: 'running', role: 'Explore', startedAt: (T + 5) * 1000 },
      { id: legacyChildId, kind: 'subagent', parent: parentId, state: 'completed', startedAt: (T + 4) * 1000 },
    ]);
    const wire = observer.entries();
    expect(errors(ExecObserved, wire[0])).toEqual([]);
    expect(JSON.stringify(wire)).not.toContain('PRIVATE SUBAGENT TASK');

    // claudePastSessions: omits subagents by default; includes them with parent + sessionKind on includeChildren: true.
    const pastDefault = await claudePastSessions(claude.dir, { cwd: CWD, limit: 20 });
    expect(pastDefault.sessions.map((s) => s.nativeId)).toEqual([parentId]);

    const pastWithChildren = await claudePastSessions(claude.dir, { cwd: CWD, limit: 20, includeChildren: true });
    expect(pastWithChildren.sessions.map((s) => s.nativeId)).toEqual([nestedChildId, legacyChildId, parentId]);
    expect(pastWithChildren.sessions.find((s) => s.nativeId === nestedChildId)).toMatchObject({
      kind: 'claude-code',
      parent: parentId,
      sessionKind: 'subagent',
    });
    expect(pastWithChildren.sessions.find((s) => s.nativeId === legacyChildId)).toMatchObject({
      kind: 'claude-code',
      parent: parentId,
      sessionKind: 'subagent',
    });
    expect(pastWithChildren.sessions.find((s) => s.nativeId === parentId)?.sessionKind).toBeUndefined();
  });

  it('codex: source.subagent.thread_spawn, forked_from_id, and thread_source=subagent rollouts are never standalone observed agents or bound, attach to parent runningChildren + children, and pastSessions respects includeChildren #EX-9', async () => {
    const base = workDir();
    const codexHome = join(base, 'codex');
    const dayDir = join(codexHome, 'sessions', '2026', '12', '06');
    const parentId = '019a0000-0000-7000-8000-000000000001';
    const spawnChildId = '019a0000-0000-7000-8000-000000000002';
    const forkChildId = '019a0000-0000-7000-8000-000000000003';
    const threadSourceChildId = '019a0000-0000-7000-8000-000000000004';

    const parentRollout = writeJsonl(
      join(dayDir, `rollout-2026-12-06T12-00-00-${parentId}.jsonl`),
      [
        { type: 'session_meta', payload: { id: parentId, cwd: CWD, timestamp: new Date((T + 2) * 1000).toISOString(), cli_version: '0.118.0', source: 'cli' } },
        { type: 'event_msg', payload: { type: 'user_message', message: 'Audit the module' } },
      ],
      T + 10,
    );
    const spawnRollout = writeJsonl(
      join(dayDir, `rollout-2026-12-06T12-00-05-${spawnChildId}.jsonl`),
      [
        {
          type: 'session_meta',
          payload: {
            id: spawnChildId,
            cwd: CWD,
            timestamp: new Date((T + 5) * 1000).toISOString(),
            agent_role: 'explorer',
            source: { subagent: { thread_spawn: { parent_thread_id: parentId } } },
          },
        },
        { type: 'event_msg', payload: { type: 'user_message', message: 'CODEX SECRET CHILD PROMPT' } },
        { type: 'event_msg', payload: { type: 'task_started' } },
      ],
      T + 15,
    );
    const forkRollout = writeJsonl(
      join(dayDir, `rollout-2026-12-06T12-00-06-${forkChildId}.jsonl`),
      [
        {
          type: 'session_meta',
          payload: {
            id: forkChildId,
            cwd: CWD,
            source: 'cli',
            timestamp: new Date((T + 6) * 1000).toISOString(),
            forked_from_id: parentId,
          },
        },
        { type: 'event_msg', payload: { type: 'user_message', message: 'User forked this session' } },
        { type: 'event_msg', payload: { type: 'task_complete' } },
      ],
      T + 12,
    );
    const threadSrcRollout = writeJsonl(
      join(dayDir, `rollout-2026-12-06T12-00-07-${threadSourceChildId}.jsonl`),
      [
        {
          type: 'session_meta',
          payload: {
            id: threadSourceChildId,
            cwd: CWD,
            timestamp: new Date((T + 7) * 1000).toISOString(),
            thread_source: 'subagent',
            parent_thread_id: parentId,
            agent_role: 'worker',
          },
        },
        { type: 'event_msg', payload: { type: 'task_started' } },
      ],
      T + 16,
    );

    expect(codexRolloutMeta(spawnRollout)).toMatchObject({ id: spawnChildId, subagent: true, parentId, role: 'explorer' });
    // User-initiated `codex fork` (source: "cli" + forked_from_id, no subagent marker) stays a standalone session!
    expect(codexRolloutMeta(forkRollout)?.subagent).toBeUndefined();
    expect(codexRolloutMeta(threadSrcRollout)).toMatchObject({ id: threadSourceChildId, subagent: true, parentId, role: 'worker' });

    const procs: FakeProc[] = [
      { pid: 100, ppid: 1, tty: null, startSec: T - 50, command: 'herdr' },
      { pid: 101, ppid: 100, tty: 'ttys001', startSec: T + 1, command: '-zsh' },
      { pid: 200, ppid: 101, tty: 'ttys001', startSec: T + 1, command: 'codex' },
      // A stray codex process holding ONLY a subagent rollout FD must be hidden (never listed or bound).
      { pid: 201, ppid: 101, tty: 'ttys002', startSec: T + 5, command: 'codex' },
    ];

    const observer = new Observer({
      claudeConfigDirs: [],
      codexHomes: [codexHome],
      agyHomes: [],
      ps: () => psText(procs),
      openFiles: (pid) => {
        if (pid === 200) return { cwd: CWD, files: [parentRollout, spawnRollout] };
        if (pid === 201) return { cwd: CWD, files: [threadSrcRollout] };
        return undefined;
      },
      uid: 501,
      herdr: 'off',
      now: () => (T + 20) * 1000,
    });
    const list = await observer.scan();

    expect(observer.discovery.findTranscript(spawnChildId, 'codex')).toBeUndefined();
    expect(observer.discovery.findTranscript(forkChildId, 'codex')).toBe(forkRollout);
    expect(observer.discovery.findTranscript(threadSourceChildId, 'codex')).toBeUndefined();
    expect(observer.discovery.findTranscript(parentId, 'codex')).toBe(parentRollout);

    expect(list).toHaveLength(1);
    const parent = list[0]!.entry;
    expect(parent.nativeId).toBe(parentId);
    expect(parent.bound).toBe(true);
    expect(parent.runningChildren).toBe(2);
    expect(parent.children).toEqual([
      { id: threadSourceChildId, kind: 'subagent', parent: parentId, state: 'running', role: 'worker', startedAt: (T + 7) * 1000 },
      { id: spawnChildId, kind: 'subagent', parent: parentId, state: 'running', role: 'explorer', startedAt: (T + 5) * 1000 },
    ]);
    const wire = observer.entries();
    expect(errors(ExecObserved, wire[0])).toEqual([]);
    expect(JSON.stringify(wire)).not.toContain('CODEX SECRET CHILD PROMPT');

    // codexPastSessions: omits subagent rollouts by default, keeps user-forked standalone sessions, and includes subagents on includeChildren: true.
    const pastDefault = await codexPastSessions(codexHome, { cwd: CWD, limit: 20 });
    expect(pastDefault.sessions.map((s) => s.nativeId)).toEqual([forkChildId, parentId]);

    const pastWithChildren = await codexPastSessions(codexHome, { cwd: CWD, limit: 20, includeChildren: true });
    expect(pastWithChildren.sessions.map((s) => s.nativeId)).toEqual([threadSourceChildId, spawnChildId, forkChildId, parentId]);
    expect(pastWithChildren.sessions.find((s) => s.nativeId === spawnChildId)).toMatchObject({
      kind: 'codex',
      parent: parentId,
      sessionKind: 'subagent',
    });
    expect(pastWithChildren.sessions.find((s) => s.nativeId === forkChildId)?.sessionKind).toBeUndefined();
    expect(pastWithChildren.sessions.find((s) => s.nativeId === threadSourceChildId)).toMatchObject({
      kind: 'codex',
      parent: parentId,
      sessionKind: 'subagent',
    });
    expect(pastWithChildren.sessions.find((s) => s.nativeId === parentId)?.sessionKind).toBeUndefined();
  });

  it('detects agy and codex subagents even when line 0 exceeds 64 KiB, and checks exact subagents parent dir #EX-9', () => {
    const dir = workDir();
    const bigPad = 'x'.repeat(70 * 1024);

    // 1. Oversized (>64 KiB) agy SYSTEM_MESSAGE line 0
    const agyBig = writeJsonl(join(dir, 'agy-big.jsonl'), [
      {
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-12-06T12:00:00Z',
        content: `[Message] timestamp=2026-12-06T12:00:00Z sender=parent-big-1 content=${bigPad}`,
      },
    ]);
    expect(agyTranscriptMeta(agyBig)).toMatchObject({ subagent: true, parentId: 'parent-big-1' });

    // 2. Oversized (>64 KiB) codex session_meta line 0
    const codexBig = writeJsonl(join(dir, 'codex-big.jsonl'), [
      {
        type: 'session_meta',
        payload: {
          id: 'child-big-codex',
          cwd: '/tmp/work',
          source: { subagent: { thread_spawn: { parent_thread_id: 'parent-big-codex', agent_role: 'reviewer' } } },
          base_instructions: bigPad,
        },
      },
    ]);
    expect(codexRolloutMeta(codexBig)).toMatchObject({
      id: 'child-big-codex',
      subagent: true,
      parentId: 'parent-big-codex',
      role: 'reviewer',
    });

    // 3. isClaudeSubagentPath checks immediate parent dir (`subagents`), not arbitrary ancestor dirs
    expect(isClaudeSubagentPath('/tmp/subagents/claude-home/projects/demo/parent-uuid.jsonl', 'parent-uuid')).toBe(false);
    expect(isClaudeSubagentPath('/tmp/claude-home/projects/demo/parent-uuid/subagents/agent-aprompt_suggestion-1.jsonl')).toBe(true);
  });

  it('keeps an already-bound parent agy process listed and bound when herdr transiently reports its in-process subagent on the same pane #EX-9', async () => {
    const base = workDir();
    const agyHome = join(base, 'agy');
    const parentId = '99999999-9999-4999-8999-999999999999';
    const childId = '88888888-8888-4888-8888-888888888888';

    writeJsonl(
      join(agyHome, 'brain', parentId, '.system_generated', 'logs', 'transcript.jsonl'),
      [{ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date(T * 1000).toISOString(), content: '<USER_REQUEST>\nWork\n</USER_REQUEST>' }],
      T + 10,
    );
    writeJsonl(
      join(agyHome, 'brain', childId, '.system_generated', 'logs', 'transcript.jsonl'),
      [
        {
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          role: 'Reviewer',
          created_at: new Date((T + 5) * 1000).toISOString(),
          content: `[Message] timestamp=2026-12-07T00:00:00Z sender=${parentId} content=Review`,
        },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING', content: 'Reviewing' },
      ],
      T + 15,
    );

    const procs: FakeProc[] = [
      { pid: 100, ppid: 1, tty: null, startSec: T - 50, command: 'herdr' },
      { pid: 101, ppid: 100, tty: 'ttys001', startSec: T - 10, command: '-zsh' },
      { pid: 200, ppid: 101, tty: 'ttys001', startSec: T + 1, command: 'agy' },
    ];
    let reportedSession = parentId;
    const herdrExec: HerdrExec = async (_path, args) => {
      return fakeHerdrExec({
        agents: [{ paneId: 'p1', shellPid: 101, agent: 'agy', status: 'working', session: { kind: 'id', value: reportedSession } }],
      })(_path, args, 1000);
    };
    const observer = new Observer({
      claudeConfigDirs: [],
      codexHomes: [],
      agyHomes: [agyHome],
      ps: () => psText(procs),
      uid: 501,
      herdrExec,
      now: () => (T + 20) * 1000,
    });

    // Scan 1: parent binds normally.
    const first = await observer.scan();
    expect(first).toHaveLength(1);
    expect(first[0]!.entry).toMatchObject({ kind: 'agy', nativeId: parentId, bound: true });

    // Scan 2: herdr momentarily flips to the in-process subagent id on the SAME pane/process.
    reportedSession = childId;
    const second = await observer.scan();
    expect(second).toHaveLength(1);
    expect(second[0]!.owner).toBe(first[0]!.owner);
    expect(second[0]!.entry).toMatchObject({ kind: 'agy', nativeId: parentId, bound: true, runningChildren: 1 });
    expect(second[0]!.entry.children).toEqual([expect.objectContaining({ id: childId, parent: parentId, state: 'running' })]);
  });

  it('agyTranscriptMeta handles multi-line WORKFLOW metadata, truncated later lines, and avoids false-positive on large USER_EXPLICIT prompts #EX-9', () => {
    const base = workDir();
    const agyHome = join(base, 'agy-meta');
    const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

    // Multi-line header with metadata on line 2 and source: WORKFLOW
    const wfPath = writeJsonl(
      join(agyHome, 'brain', 'wf-child', '.system_generated', 'logs', 'transcript.jsonl'),
      [
        { step_index: 0, type: 'SYSTEM_INIT', status: 'DONE', created_at: new Date(T * 1000).toISOString() },
        { step_index: 1, source: 'WORKFLOW', type: 'SYSTEM_MESSAGE', parentConversationId: parentId, content: 'run step' },
      ],
      T + 5,
    );
    expect(agyTranscriptMeta(wfPath, (T + 5) * 1000, (T + 10) * 1000)).toMatchObject({
      subagent: true,
      parentId,
    });

    // Truncated line 1 (> 64 KiB) with SYSTEM_MESSAGE sender=<parentId>
    const bigPayload = 'x'.repeat(70_000);
    const truncPath = writeJsonl(
      join(agyHome, 'brain', 'trunc-child', '.system_generated', 'logs', 'transcript.jsonl'),
      [
        { step_index: 0, type: 'SYSTEM_INIT', status: 'DONE' },
        {
          step_index: 1,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          content: `[Message] timestamp=2026-12-08T00:00:00Z sender=${parentId} content=${bigPayload}`,
        },
      ],
      T + 6,
    );
    expect(agyTranscriptMeta(truncPath, (T + 6) * 1000, (T + 10) * 1000)).toMatchObject({
      subagent: true,
      parentId,
    });

    // Large (> 64 KiB) interactive USER_EXPLICIT prompt quoting `[Message] sender=...` MUST NOT false-positive
    const userPath = writeJsonl(
      join(agyHome, 'brain', 'user-big', '.system_generated', 'logs', 'transcript.jsonl'),
      [
        {
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          content: `Please inspect this log line: [Message] timestamp=2026-12-08T00:00:00Z sender=${parentId} ${bigPayload}`,
        },
      ],
      T + 7,
    );
    expect(agyTranscriptMeta(userPath, (T + 7) * 1000, (T + 10) * 1000)?.subagent).toBeUndefined();
  });

  it('claude-code: skips >24 leading api-request lines before detecting isSidechain sidechain #EX-9', async () => {
    const base = workDir();
    const claude = claudeDir(base);
    const parentId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const childId = 'agent-many-api-lines';
    claude.transcript(
      CWD,
      parentId,
      [{ type: 'user', sessionId: parentId, cwd: CWD, timestamp: new Date((T + 1) * 1000).toISOString(), message: { content: 'Main work' } }],
      T + 5,
    );
    const apiNoise = Array.from({ length: 30 }, (_, i) => ({ type: 'api-request', seq: i }));
    claude.transcript(
      CWD,
      childId,
      [
        ...apiNoise,
        {
          type: 'user',
          isSidechain: true,
          parentSessionId: parentId,
          sessionId: parentId,
          cwd: CWD,
          timestamp: new Date((T + 3) * 1000).toISOString(),
          message: { content: 'Subagent task' },
        },
      ],
      T + 8,
    );
    claude.registry(200, { sessionId: parentId, cwd: CWD, procStartSec: T + 1, status: 'busy' });
    const observer = new Observer({
      claudeConfigDirs: [claude.dir],
      codexHomes: [],
      agyHomes: [],
      ps: () =>
        psText([
          { pid: 100, ppid: 1, tty: null, startSec: T - 50, command: 'herdr' },
          { pid: 101, ppid: 100, tty: 'ttys001', startSec: T - 10, command: '-zsh' },
          { pid: 200, ppid: 101, tty: 'ttys001', startSec: T + 1, command: 'claude' },
        ]),
      uid: 501,
      herdr: 'off',
      now: () => (T + 10) * 1000,
    });
    const list = await observer.scan();
    expect(list).toHaveLength(1);
    expect(list[0]!.entry.nativeId).toBe(parentId);
    expect(list[0]!.entry.children).toEqual([expect.objectContaining({ id: childId, parent: parentId })]);
  });
});
