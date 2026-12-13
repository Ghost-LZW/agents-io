import { expect, it } from 'vitest';
import { AgentReachEntry, check, formatAgentsListLines, type SessionInfo } from '@agents-io/protocol';
import { ownerAgentActivity } from '../src/agent-activity.js';

const base: SessionInfo = {
  sessionKey: 's', state: 'idle', live: true, harness: 'demo', head: 4, queued: 2, pendingRequests: [],
  placement: { machine: 'local', self: true, running: false, hosting: 'headless', state: 'ready' },
};
const line = { session: 's', machine: 'local', state: 'idle', listening: [], can: [] };

it('resolves the effective steer path including terminals, read-only and away machines', () => {
  const path = (caps: SessionInfo['caps']) => ownerAgentActivity({ ...base, caps }).steerPath;
  expect(path(undefined)).toBeUndefined();
  expect(path({ steer: 'tool_boundary' })).toBe('tool_boundary');
  expect(path({ steer: 'native' })).toBe('native');
  expect(path({ input: 'limited', steer: 'native', typeAhead: false })).toBe('queue');
  expect(path({ input: 'limited', steer: 'none', typeAhead: true })).toBe('terminal');
  expect(path({ input: 'none', steer: 'native' })).toBe('read_only');
  const away = ownerAgentActivity({ ...base, runningChildren: 2, caps: { available: 'away', interrupt: true } });
  expect(away).toEqual({ queued: 2, hosting: 'headless', steerPath: 'away' });
});

it('uses process evidence independently from a live lane, keeps bounded counts and sanitizes pane coordinates', () => {
  expect(ownerAgentActivity(base).running).toBe(false);
  expect(ownerAgentActivity({ ...base, placement: undefined }).running).toBeUndefined();
  const pane = { mux: 'herdr', server: 'desk', id: 'p1', extra: 'unrelated' };
  const tasks = { running: 2, awaited: 1, revision: 4, workflow: 1, subagent: 0, command: 1, partial: true as const };
  const activity = ownerAgentActivity({
    ...base, placement: { ...base.placement!, running: true, hosting: 'pane', pane },
    tasks, runningChildren: 5, caps: { input: 'limited', typeAhead: true, interrupt: true },
  });
  expect(activity).toMatchObject({ running: true, tasks, queued: 2, steerPath: 'terminal', interrupt: true });
  expect(activity).not.toHaveProperty('runningChildren');
  expect(activity.pane).toEqual({ mux: 'herdr', server: 'desk', id: 'p1' });
  const entry = { ...line, activity };
  expect(check(AgentReachEntry, entry)).toBe(true);
  const [text] = formatAgentsListLines({ agents: [entry] });
  expect(text).toContain('pane=desk/p1');
  expect(text).toContain('workflow=1');
  expect(text).toContain('command=1');
  expect(text).toContain('partial');
  expect(text).not.toContain('unrelated');
});
