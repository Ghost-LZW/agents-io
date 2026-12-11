import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { execCid, type HarnessEvent } from '@agents-io/protocol';
import { type RunningExecutor } from '../src/executor.js';
import { FakeHost, startExecutor, HOST_ID, bid, input, quietLog, run, setup, tmp } from './helpers.js';
import { fakeHerdr, flag, writeRegistry, type FakeHerdrState, type StubStart } from './pane/helpers.js';

/*
 * A session started in a herdr tab follows its subagents as an observed one does (decision 68: one
 * kind of session): a running subagent says what it does (`item.progress`), and a Codex background
 * run ends when its own rollout ends (a durable `item.completed`, `run: completed`). Passing events
 * are not sent over the link (bindings.ts), so `item.progress` is looked for where the session hands
 * its events to the executor.
 */

const timers = { backoffMinMs: 50, backoffMaxMs: 200, refusedMs: 400 };
let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

const jsonl = (lines: unknown[]) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
const now = () => new Date().toISOString();

async function startPane(kind: 'claude-code' | 'codex', stub: (st: StubStart, h: FakeHerdrState, dirs: { claudeDir: string; codexHome: string }) => void) {
  const host = new FakeHost();
  cleanup.push(() => host.close());
  const url = await host.ready();
  const base = tmp('aio-pane-subagents-');
  const claudeDir = join(base, 'claude-config');
  const codexHome = join(base, 'codex-home');
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(join(base, 'bin'));
  const bin = join(base, 'bin', kind === 'codex' ? 'codex' : 'claude');
  writeFileSync(bin, '#!/bin/sh\necho "stub"\n');
  chmodSync(bin, 0o755);
  const s = setup(url, {
    harnesses: kind === 'codex' ? { codex: { use: 'codex', executable: bin, home: codexHome } } : { claude: { use: 'claude-code', executable: bin, configDir: claudeDir } },
    pane: { startTimeoutMs: 1000 },
  });
  const app = join(s.work, 'app');
  mkdirSync(app);
  const f = fakeHerdr({ servers: [{ name: 'default', default: true, id: 'srv-1' }] });
  f.state.stub = (st) => stub(st, f.state, { claudeDir, codexHome });
  const exec: RunningExecutor = await startExecutor({
    stateDir: s.stateDir,
    configPath: s.configPath,
    log: quietLog([]),
    timers,
    self: ['/usr/bin/node', '/opt/aio-exec/main.js'],
    pane: {
      exec: f.exec,
      pace: { pollMs: 20, shellMs: 400, reportMs: 3000, herdrMs: 20, runningMs: 20, idleMs: 40, moveMs: 5000 },
      inputPace: { delayMs: [10, 10, 10], receiptMs: 600, secondMs: 300, readyEveryMs: 20, readyRepeatMs: 100, resumeMs: 1500 },
      cardsPace: { readEveryMs: 30, stableMs: 60, quietMs: 300 },
      held: async () => [],
      alive: () => true,
      proc: (pid) => ({ startSec: 100, command: pid === process.pid ? `${bin} --session-id stub` : 'other' }),
    },
  });
  cleanup.push(() => exec.stop());
  await host.hello();
  host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });
  // Every event a session hands the executor, passing ones too.
  const handed: { bid: string; ev: HarnessEvent }[] = [];
  const rt = exec.runtimes.get(HOST_ID) as unknown as { onEvent: (instance: string, bid: string, ev: HarnessEvent, fromProxy?: boolean) => void };
  const onEvent = rt.onEvent.bind(rt);
  rt.onEvent = (instance, b, ev, fromProxy) => {
    handed.push({ bid: b, ev });
    onEvent(instance, b, ev, fromProxy);
  };
  const B = bid(kind === 'codex' ? 'x' : 'c');
  const harness = kind === 'codex' ? 'codex' : 'claude';
  expect((await host.cmd({ cid: execCid.open(B, 1, 1), op: 'open', bid: B, n: 1, gen: 1, he: 1, harness, cwd: app, run, pane: { start: 'turn' } })).ok).toBe(true);
  expect((await host.cmd({ cid: execCid.startTurn('turn_1'), op: 'startTurn', bid: B, n: 2, gen: 1, he: 1, turnId: 'turn_1', inputs: [input('in_1', 'Find the date bug')] })).ok).toBe(true);
  const events = (): HarnessEvent[] => host.evs(B).map((e) => e.e);
  const handedOf = (): HarnessEvent[] => handed.filter((h) => h.bid === B).map((h) => h.ev);
  return { host, events, handed: handedOf };
}

describe('subagents of a pane-hosted session (decision 68)', () => {
  it('Claude Code: a running Agent call says its steps and elapsed time (item.progress)', async () => {
    const t = await startPane('claude-code', (st, h, { claudeDir }) => {
      const uuid = flag(st.argv, '--session-id')!;
      writeRegistry(claudeDir, h.shellPid, uuid, st.cwd);
      const dir = join(claudeDir, 'projects', st.cwd.replace(/[^A-Za-z0-9-]/g, '-'));
      const sub = join(dir, uuid, 'subagents');
      mkdirSync(sub, { recursive: true });
      const side = (uuid: string, type: string, content: unknown, id = `sm-${uuid}`) => ({
        type,
        uuid,
        isSidechain: true,
        agentId: 'agent1',
        timestamp: now(),
        message: type === 'assistant' ? { id, role: 'assistant', model: 'model-b', content } : { role: 'user', content },
      });
      writeFileSync(
        join(sub, 'agent-agent1.jsonl'),
        jsonl([
          side('s1', 'user', 'Read src/date.ts and find the bug'),
          side('s2', 'assistant', [{ type: 'tool_use', id: 'toolu_s1', name: 'Read', input: { file_path: '/repo/src/date.ts' } }]),
          side('s3', 'user', [{ type: 'tool_result', tool_use_id: 'toolu_s1', content: 'export const parse = () => 1;' }]),
        ]),
      );
      writeFileSync(join(sub, 'agent-agent1.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Look at the parser', toolUseId: 'toolu_A' }));
      const prompt = st.argv.at(-1)!;
      writeFileSync(
        join(dir, `${uuid}.jsonl`),
        jsonl([
          { type: 'user', message: { role: 'user', content: prompt }, uuid: 'u-1', promptId: `p-${uuid.slice(0, 8)}-1`, timestamp: now(), sessionId: uuid, cwd: st.cwd, isSidechain: false, entrypoint: 'cli' },
          {
            type: 'assistant',
            message: { id: 'msg_1', role: 'assistant', model: 'claude-test', content: [{ type: 'tool_use', id: 'toolu_A', name: 'Agent', input: { description: 'Look at the parser', prompt: 'Read src/date.ts and find the bug', subagent_type: 'Explore' } }], stop_reason: 'tool_use' },
            uuid: 'a-1',
            timestamp: now(),
            sessionId: uuid,
            isSidechain: false,
          },
        ]),
      );
    });
    await t.host.waitFor(() => t.events().find((e) => e.body.t === 'item.started' && e.body.item.itemId === 'toolu_A'));
    const progress = await t.host.waitFor(() => t.handed().find((e) => e.body.t === 'item.progress' && e.body.itemId === 'toolu_A'));
    const body = progress.body as { steps?: number; elapsedMs?: number; text?: string };
    expect(body.steps).toBeGreaterThanOrEqual(1);
    expect(typeof body.elapsedMs).toBe('number');
    expect(progress.durability).toBe('ephemeral');
  }, 20_000);

  it('Codex: a background subagent run ends when its own rollout ends (durable item.completed, run completed)', async () => {
    const nativeId = 'codex-parent-1';
    const childId = 'codex-child-1';
    let parentPath = '';
    const t = await startPane('codex', (st, h, { codexHome }) => {
      const prompt = st.argv[st.argv.indexOf('--') + 1]!;
      const day = join(codexHome, 'sessions', '2026', '12', '11');
      mkdirSync(day, { recursive: true });
      const ts = now();
      writeFileSync(
        join(day, `rollout-2026-12-11T00-00-01-${childId}.jsonl`),
        jsonl([
          { timestamp: ts, type: 'session_meta', payload: { id: childId, cwd: st.cwd, originator: 'codex_cli_rs', cli_version: '0.174.0' } },
          { timestamp: ts, type: 'event_msg', payload: { type: 'task_started', turn_id: 'ch_1', turn_attribution: { turn_trigger: 'user' } } },
          { timestamp: ts, type: 'event_msg', payload: { type: 'item_completed', turn_id: 'ch_1', item: { type: 'UserMessage', id: 'cu_1', content: [{ type: 'text', text: 'Check edge cases' }] } } },
          { timestamp: ts, type: 'event_msg', payload: { type: 'item_completed', turn_id: 'ch_1', item: { type: 'AgentMessage', id: 'ca_1', phase: 'final_answer', content: [{ type: 'text', text: 'All edge cases look good' }] } } },
          { timestamp: ts, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'ch_1', last_agent_message: 'All edge cases look good', duration_ms: 5 } },
        ]),
      );
      parentPath = join(day, `rollout-2026-12-11T00-00-00-${nativeId}.jsonl`);
      writeFileSync(
        parentPath,
        jsonl([
          { timestamp: ts, type: 'session_meta', payload: { id: nativeId, cwd: st.cwd, originator: 'codex_cli_rs', cli_version: '0.174.0' } },
          { timestamp: ts, type: 'event_msg', payload: { type: 'task_started', turn_id: 'cx_1', turn_attribution: { turn_trigger: 'user' } } },
          { timestamp: ts, type: 'event_msg', payload: { type: 'item_completed', turn_id: 'cx_1', item: { type: 'UserMessage', id: 'u_1', content: [{ type: 'text', text: prompt }] } } },
          {
            timestamp: ts,
            type: 'event_msg',
            payload: { type: 'item_completed', turn_id: 'cx_1', item: { type: 'CollabAgentToolCall', id: 'sub1', tool: 'spawn_agent', status: 'completed', prompt: 'Check edge cases', new_thread_id: childId } },
          },
          { timestamp: ts, type: 'event_msg', payload: { type: 'item_completed', turn_id: 'cx_1', item: { type: 'AgentMessage', id: 'a_1', phase: 'final_answer', content: [{ type: 'text', text: 'Started a helper.' }] } } },
          { timestamp: ts, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'cx_1', last_agent_message: 'Started a helper.', duration_ms: 5 } },
        ]),
      );
      h.agents = () => [{ pane_id: 'w1:p2', agent: 'codex', agent_status: 'idle', agent_session: { kind: 'path', value: parentPath, agent: 'codex' } }];
    });
    const started = await t.host.waitFor(() =>
      t.events().find((e) => e.body.t === 'item.completed' && e.body.item.itemId === 'sub1' && (e.body.item.detail as { run?: string } | undefined)?.run === 'running'),
    );
    expect((started.body as { item: { detail: { agentId?: string } } }).item.detail.agentId).toBe(childId);
    const ended = await t.host.waitFor(() =>
      t.events().find((e) => e.body.t === 'item.completed' && e.body.item.itemId === 'sub1' && (e.body.item.detail as { run?: string } | undefined)?.run === 'completed'),
    );
    expect(ended.durability).toBe('durable');
    expect((ended.body as { item: { detail: { report?: { text: string } } } }).item.detail.report).toEqual({ text: 'All edge cases look good' });
  }, 20_000);
});
