import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HarnessEvent } from '@agents-io/protocol';
import type { Instance } from '../../src/config.js';
import { Discovery, fileKeyOf, resolveParkedClaudeRegistry } from '../../src/observe/discover.js';
import { Observer } from '../../src/observe/observer.js';
import { claudeContinuedIn } from '../../src/observe/parse-claude.js';
import { OBSERVE_CURSOR_OPTION, ObserveHarness, type ObsCursor } from '../../src/observe/session.js';
import { CLAUDE_SKIP_PREFIXES, claudeKey, scanContinuationFile } from '../../src/observe/tail.js';
import { paneDriverFor } from '../../src/pane/drivers.js';
import { PaneHerdr } from '../../src/pane/herdr.js';
import type { LaunchServer } from '../../src/pane/launch.js';
import { PANE_OPTION, PaneHarness } from '../../src/pane/session.js';
import { fakeHerdr } from '../pane/helpers.js';
import { claudeDir, lstart, psText, tmp } from './helpers.js';

const T = 1_798_000_000;
const CWD = '/home/dev/src/app';
const PID = 3931221;
const BG_PID = 1498834;
const OLD_ID = 'b769e3c5-88b1-4681-923d-524743449574';
const NEW_ID = '32fe93e5-dd99-419d-9bde-af58ab3c559a';
const THIRD_ID = '99aa11bb-2222-4ccc-8ddd-1234567890ef';

let stops: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const s of stops.reverse()) await s();
  stops = [];
});

async function waitFor(fn: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('timed out waiting for condition');
}

function writeRawRegistry(dir: string, pid: number, obj: Record<string, unknown>): void {
  mkdirSync(join(dir, 'sessions'), { recursive: true });
  writeFileSync(join(dir, 'sessions', `${pid}.json`), JSON.stringify(obj));
}

function userPrompt(uuid: string, sessionId: string, text: string, ts: string, promptId: string) {
  return {
    type: 'user',
    uuid,
    sessionId,
    timestamp: ts,
    promptId,
    permissionMode: 'bypassPermissions',
    message: { role: 'user', content: text },
  };
}

function assistantToolUse(uuid: string, sessionId: string, msgId: string, toolId: string, ts: string) {
  return {
    type: 'assistant',
    uuid,
    sessionId,
    timestamp: ts,
    message: {
      id: msgId,
      role: 'assistant',
      model: 'claude-sonnet-5-5',
      content: [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'echo hi' } }],
    },
  };
}

function userToolResult(uuid: string, sessionId: string, toolId: string, output: string, ts: string) {
  return {
    type: 'user',
    uuid,
    sessionId,
    timestamp: ts,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolId, content: output }],
    },
  };
}

function assistantText(uuid: string, sessionId: string, msgId: string, text: string, ts: string, stop = 'end_turn') {
  return {
    type: 'assistant',
    uuid,
    sessionId,
    timestamp: ts,
    message: {
      id: msgId,
      role: 'assistant',
      model: 'claude-sonnet-5-5',
      stop_reason: stop,
      content: [{ type: 'text', text }],
    },
  };
}

function turnDuration(uuid: string, sessionId: string, durationMs: number, ts: string) {
  return { type: 'system', subtype: 'turn_duration', uuid, sessionId, durationMs, timestamp: ts };
}

function continuedIn(sessionId: string, continuedInSessionId: string, ts: string) {
  return { type: 'continued-in', timestamp: ts, sessionId, continuedInSessionId };
}

describe('Claude Code parkedJobId & continued-in seamless continuation', () => {
  it('resolves parkedJobId chains, ignores dead/mismatched bg pids, and guards cycles', async () => {
    const base = tmp();
    const c = claudeDir(base);

    writeRawRegistry(c.dir, PID, {
      pid: PID,
      sessionId: OLD_ID,
      cwd: CWD,
      procStart: lstart(T),
      kind: 'interactive',
      entrypoint: 'cli',
      status: 'busy',
      parkedJobId: '32fe93e5',
    });
    // Live bg continuation
    writeRawRegistry(c.dir, BG_PID, {
      pid: BG_PID,
      sessionId: NEW_ID,
      cwd: CWD,
      procStart: '249016843',
      kind: 'bg',
      entrypoint: 'cli',
      jobId: '32fe93e5',
      status: 'idle',
      updatedAt: T * 1000 + 2000,
    });

    // Matching Linux procStart ticks resolves to NEW_ID + idle + continuedFrom
    const res = resolveParkedClaudeRegistry(
      c.dir,
      { sessionId: OLD_ID, status: 'busy', parkedJobId: '32fe93e5' },
      { alive: (p) => p === BG_PID, procStartTicks: (p) => (p === BG_PID ? '249016843' : undefined) },
    );
    expect(res).toEqual({
      sessionId: NEW_ID,
      status: 'idle',
      continuedFrom: [OLD_ID],
      parkedPid: BG_PID,
    });

    // Mismatched procStart ticks rejects stale/reused bg PID
    const staleTicks = resolveParkedClaudeRegistry(
      c.dir,
      { sessionId: OLD_ID, status: 'busy', parkedJobId: '32fe93e5' },
      { alive: (p) => p === BG_PID, procStartTicks: () => '999999999' },
    );
    expect(staleTicks).toEqual({ sessionId: OLD_ID, status: 'busy' });

    // Dead bg PID falls back cleanly to initial sessionId
    const dead = resolveParkedClaudeRegistry(
      c.dir,
      { sessionId: OLD_ID, status: 'busy', parkedJobId: '32fe93e5' },
      { alive: () => false },
    );
    expect(dead).toEqual({ sessionId: OLD_ID, status: 'busy' });

    // Chained park A -> B -> C with cycle back to first jobId stops safely
    writeRawRegistry(c.dir, BG_PID, {
      pid: BG_PID,
      sessionId: NEW_ID,
      cwd: CWD,
      kind: 'bg',
      jobId: '32fe93e5',
      parkedJobId: '99aa11bb',
      status: 'busy',
    });
    writeRawRegistry(c.dir, BG_PID + 1, {
      pid: BG_PID + 1,
      sessionId: THIRD_ID,
      cwd: CWD,
      kind: 'bg',
      jobId: '99aa11bb',
      parkedJobId: '32fe93e5',
      status: 'idle',
    });
    const chained = resolveParkedClaudeRegistry(
      c.dir,
      { sessionId: OLD_ID, status: 'busy', parkedJobId: '32fe93e5' },
      { alive: (p) => p === BG_PID || p === BG_PID + 1 },
    );
    expect(chained).toEqual({
      sessionId: THIRD_ID,
      status: 'idle',
      continuedFrom: [OLD_ID, NEW_ID],
      parkedPid: BG_PID + 1,
    });

    // claudeDriver.proveProcess uses parkedJobId resolution
    const driver = paneDriverFor('claude-code');
    const proof = await driver.proveProcess({
      pid: PID,
      startSec: T,
      dirs: [c.dir],
      inst: { name: 'claude', kind: 'claude-code', env: {}, profiles: {}, options: {}, run: {}, launch: {} } as unknown as Instance,
      alive: (p) => p === BG_PID || p === BG_PID + 1,
    });
    expect(proof).toEqual({
      nativeId: THIRD_ID,
      status: 'idle',
      continuedFrom: [OLD_ID, NEW_ID],
    });
  });

  it('Discovery resolves parkedJobId while keeping interactive kind and reporting continuedFrom', async () => {
    const base = tmp();
    const c = claudeDir(base);
    writeRawRegistry(c.dir, PID, {
      pid: PID,
      sessionId: OLD_ID,
      cwd: CWD,
      procStart: lstart(T),
      kind: 'interactive',
      entrypoint: 'cli',
      status: 'busy',
      parkedJobId: '32fe93e5',
    });
    writeRawRegistry(c.dir, BG_PID, {
      pid: BG_PID,
      sessionId: NEW_ID,
      cwd: CWD,
      procStart: lstart(T + 10),
      kind: 'bg',
      entrypoint: 'cli',
      jobId: '32fe93e5',
      status: 'idle',
    });
    c.transcript(CWD, NEW_ID, [userPrompt('u1', NEW_ID, 'hello', '2026-12-23T04:49:00.000Z', 'p1')]);

    const ps = () =>
      psText([
        { pid: 100, ppid: 1, startSec: T - 100, command: '/Applications/iTerm.app/Contents/MacOS/iTerm2' },
        { pid: 200, ppid: 100, startSec: T - 50, command: '-zsh' },
        { pid: PID, ppid: 200, startSec: T, command: 'claude' },
        { pid: BG_PID - 2, ppid: PID, tty: null, startSec: T + 10, command: 'claude.exe daemon run --origin transient' },
        { pid: BG_PID - 1, ppid: BG_PID - 2, tty: null, startSec: T + 10, command: 'claude bg-pty-host --bg-pty-host /tmp/sock' },
        { pid: BG_PID, ppid: BG_PID - 1, tty: 'pts/20', startSec: T + 10, command: 'claude bg-spare --bg-spare /tmp/sock' },
      ]);

    const discovery = new Discovery({ claudeConfigDirs: [c.dir], ps, herdr: 'off' });
    const list = await discovery.scan();
    expect(list).toHaveLength(1);
    expect(list[0]!.pid).toBe(PID);
    expect(list[0]!.entry.bound).toBe(true);
    expect(list[0]!.entry.nativeId).toBe(NEW_ID);
    expect(list[0]!.entry.state).toBe('idle');
    expect(list[0]!.continuedFrom).toEqual([OLD_ID]);
  });

  it('claudeContinuedIn and scanContinuationFile locate exact resumeOffset and open turnStart', () => {
    expect(claudeContinuedIn(continuedIn(OLD_ID, NEW_ID, '2026-12-23T04:49:30.199Z'))).toBe(NEW_ID);
    expect(claudeContinuedIn(continuedIn(OLD_ID, OLD_ID, '2026-12-23T04:49:30.199Z'))).toBeUndefined();
    expect(claudeContinuedIn({ type: 'user', uuid: 'u1' })).toBeUndefined();

    const base = tmp();
    const c = claudeDir(base);
    const l1 = userPrompt('u-open', OLD_ID, 'run check', '2026-12-23T04:49:00.000Z', 'p1');
    const l2 = assistantToolUse('a-tool', OLD_ID, 'msg_1', 'toolu_1', '2026-12-23T04:49:05.000Z');
    const l3 = userToolResult('u-res', OLD_ID, 'toolu_1', 'hi', '2026-12-23T04:49:10.000Z');
    const l4 = assistantText('a-done', NEW_ID, 'msg_2', 'all good after park', '2026-12-23T04:49:35.000Z');
    const newPath = c.transcript(CWD, NEW_ID, [l1, l2, l3, l4]);

    const scan = scanContinuationFile(newPath, 'u-res', 'u-open', claudeKey, CLAUDE_SKIP_PREFIXES);
    expect(scan).toBeDefined();
    expect(scan!.found).toBe(true);
    expect(scan!.turnStart).toBe(0);
    const expectedAfterL3 = Buffer.byteLength([l1, l2, l3].map((x) => JSON.stringify(x)).join('\n') + '\n');
    expect(scan!.resumeOffset).toBe(expectedAfterL3);
  });

  it('PaneSession seamlessly continues mid-turn across continued-in + parkedJobId without ending or duplicating', async () => {
    const base = tmp();
    const c = claudeDir(base);
    writeRawRegistry(c.dir, PID, {
      pid: PID,
      sessionId: OLD_ID,
      cwd: CWD,
      procStart: lstart(T),
      kind: 'interactive',
      entrypoint: 'cli',
      status: 'busy',
    });

    const prefix = [
      userPrompt('u-1', OLD_ID, 'check status', '2026-12-23T04:49:00.000Z', 'prompt-1'),
      assistantToolUse('a-1', OLD_ID, 'msg_1', 'toolu_1', '2026-12-23T04:49:05.000Z'),
      userToolResult('u-2', OLD_ID, 'toolu_1', 'ok', '2026-12-23T04:49:10.000Z'),
    ];
    const oldPath = c.transcript(CWD, OLD_ID, []);

    const f = fakeHerdr({ agents: () => [{ pane_id: 'w27:pNS', agent: 'claude-code', agent_status: 'working' }] });
    const harness = new PaneHarness('pane:claude', {
      settings: { herdr: 'auto', kinds: ['claude-code'], startTimeoutMs: 1000, default: 'headless', claudeConfigDirs: [c.dir], closeExitedMs: false, closeWaitMs: 1000, closeIdleMs: false, maxOpenTabs: false },
      herdr: new PaneHerdr({ exec: f.exec }),
      launcher: {} as LaunchServer,
      env: {},
      alive: (p) => p === PID || p === BG_PID,
      held: async () => [],
      pace: { pollMs: 15, shellMs: 200, reportMs: 1000, herdrMs: 20, runningMs: 15, idleMs: 25, moveMs: 500 },
    });
    stops.push(() => harness.dispose());

    const nativeIds: string[] = [];
    const endedReasons: string[] = [];
    const instance = { name: 'claude', kind: 'claude-code', env: {}, profiles: {}, options: {}, run: {}, launch: { configDir: c.dir }, module: {} as never, adapter: () => harness } as unknown as Instance;
    const s = await harness.open({
      sessionKey: 'b_park_live',
      generation: 1,
      cwd: CWD,
      run: { harness: 'claude', model: '', profile: 'default' },
      options: {
        [PANE_OPTION]: {
          pane: { start: 'turn' },
          instance,
          follow: { nativeId: OLD_ID, pid: PID, startSec: T, server: 'default', pane: 'w27:pNS' },
          hooks: {
            tab: () => undefined,
            tabDone: () => undefined,
            launch: () => undefined,
            nativeId: (id: string) => nativeIds.push(id),
            ended: (why: string) => endedReasons.push(why),
          },
        },
      },
    });

    const events: HarnessEvent[] = [];
    const reader = (async () => {
      for await (const e of s.events) events.push(e);
    })();
    stops.push(async () => {
      await s.close('shutdown').catch(() => undefined);
      await reader.catch(() => undefined);
    });

    await waitFor(() => events.some((e) => e.body.t === 'session.bound'));
    appendFileSync(oldPath, prefix.map((x) => JSON.stringify(x)).join('\n') + '\n');

    // Wait for initial mid-turn tool result to be read from OLD_ID
    await waitFor(() => events.some((e) => e.body.t === 'item.completed' && e.body.item.type === 'command'));

    // Now Claude parks the interactive process into BG_PID + writes continued-in and NEW_ID transcript
    const continuation = [
      ...prefix,
      assistantText('a-2', NEW_ID, 'msg_2', 'finished mid-turn after park', '2026-12-23T04:49:35.000Z'),
      turnDuration('sys-1', NEW_ID, 35000, '2026-12-23T04:49:36.000Z'),
      userPrompt('u-3', NEW_ID, 'second turn after park', '2026-12-23T04:50:00.000Z', 'prompt-2'),
      assistantText('a-3', NEW_ID, 'msg_3', 'second reply live', '2026-12-23T04:50:05.000Z'),
      turnDuration('sys-2', NEW_ID, 5000, '2026-12-23T04:50:06.000Z'),
    ];
    c.transcript(CWD, NEW_ID, continuation);
    appendFileSync(oldPath, JSON.stringify(continuedIn(OLD_ID, NEW_ID, '2026-12-23T04:49:30.199Z')) + '\n');
    writeRawRegistry(c.dir, PID, {
      pid: PID,
      sessionId: OLD_ID,
      cwd: CWD,
      procStart: lstart(T),
      kind: 'interactive',
      entrypoint: 'cli',
      status: 'busy',
      parkedJobId: '32fe93e5',
    });
    writeRawRegistry(c.dir, BG_PID, {
      pid: BG_PID,
      sessionId: NEW_ID,
      cwd: CWD,
      kind: 'bg',
      entrypoint: 'cli',
      jobId: '32fe93e5',
      status: 'idle',
    });

    await waitFor(() =>
      events.some((e) => e.body.t === 'text.snapshot' && e.body.text.includes('second reply live')) &&
      events.filter((e) => e.body.t === 'turn.completed').length === 2,
    );

    // Session stayed alive, updated nativeId, and emitted zero duplicates
    expect(endedReasons).toEqual([]);
    expect(s.nativeId?.()).toBe(NEW_ID);
    expect(nativeIds).toContain(NEW_ID);
    expect(events.some((e) => e.body.t === 'session.bound' && e.body.nativeId === NEW_ID)).toBe(true);
    expect(events.filter((e) => e.body.t === 'turn.started')).toHaveLength(2);
    expect(events.filter((e) => e.body.t === 'item.completed' && e.body.item.type === 'command')).toHaveLength(1);
    const secondText = events.find((e) => e.body.t === 'text.snapshot' && e.body.text.includes('second reply live'));
    expect((secondText?.native as { obs?: ObsCursor } | undefined)?.obs?.nativeId).toBe(NEW_ID);
  });

  it('PaneSession reopens from a pre-park cursor on OLD_ID and catches up across continued-in without duplicates', async () => {
    const base = tmp();
    const c = claudeDir(base);
    writeRawRegistry(c.dir, PID, {
      pid: PID,
      sessionId: OLD_ID,
      cwd: CWD,
      procStart: lstart(T),
      kind: 'interactive',
      entrypoint: 'cli',
      status: 'busy',
      parkedJobId: '32fe93e5',
    });
    writeRawRegistry(c.dir, BG_PID, {
      pid: BG_PID,
      sessionId: NEW_ID,
      cwd: CWD,
      kind: 'bg',
      entrypoint: 'cli',
      jobId: '32fe93e5',
      status: 'idle',
    });

    const prefix = [
      userPrompt('u-1', OLD_ID, 'check status', '2026-12-23T04:49:00.000Z', 'prompt-1'),
      assistantToolUse('a-1', OLD_ID, 'msg_1', 'toolu_1', '2026-12-23T04:49:05.000Z'),
      userToolResult('u-2', OLD_ID, 'toolu_1', 'ok', '2026-12-23T04:49:10.000Z'),
    ];
    const oldPath = c.transcript(CWD, OLD_ID, [...prefix, continuedIn(OLD_ID, NEW_ID, '2026-12-23T04:49:30.199Z')]);
    c.transcript(CWD, NEW_ID, [
      ...prefix,
      assistantText('a-2', NEW_ID, 'msg_2', 'post-park completion', '2026-12-23T04:49:35.000Z'),
      turnDuration('sys-1', NEW_ID, 35000, '2026-12-23T04:49:36.000Z'),
      userPrompt('u-3', NEW_ID, 'later turn', '2026-12-23T05:10:00.000Z', 'prompt-2'),
      assistantText('a-3', NEW_ID, 'msg_3', 'later reply', '2026-12-23T05:10:05.000Z'),
      turnDuration('sys-2', NEW_ID, 5000, '2026-12-23T05:10:06.000Z'),
    ]);

    const cursor: ObsCursor = {
      nativeId: OLD_ID,
      fileKey: fileKeyOf(OLD_ID, oldPath),
      turnStart: 0,
      turnKey: 'u-1',
      // turn.started + permission.mode + user_message + item.started(command) + item.completed(command) = 5 events already emitted before park
      n: 5,
    };

    const f = fakeHerdr({ agents: () => [{ pane_id: 'w27:pNS', agent: 'claude-code', agent_status: 'idle' }] });
    const harness = new PaneHarness('pane:claude', {
      settings: { herdr: 'auto', kinds: ['claude-code'], startTimeoutMs: 1000, default: 'headless', claudeConfigDirs: [c.dir], closeExitedMs: false, closeWaitMs: 1000, closeIdleMs: false, maxOpenTabs: false },
      herdr: new PaneHerdr({ exec: f.exec }),
      launcher: {} as LaunchServer,
      env: {},
      alive: (p) => p === PID || p === BG_PID,
      held: async () => [],
      pace: { pollMs: 15, shellMs: 200, reportMs: 1000, herdrMs: 20, runningMs: 15, idleMs: 25, moveMs: 500 },
    });
    stops.push(() => harness.dispose());

    const nativeIds: string[] = [];
    const instance = { name: 'claude', kind: 'claude-code', env: {}, profiles: {}, options: {}, run: {}, launch: { configDir: c.dir }, module: {} as never, adapter: () => harness } as unknown as Instance;
    const s = await harness.open({
      sessionKey: 'b_park_reopen',
      generation: 1,
      cwd: CWD,
      run: { harness: 'claude', model: '', profile: 'default' },
      options: {
        [PANE_OPTION]: {
          pane: { start: 'turn' },
          instance,
          follow: { nativeId: OLD_ID, pid: PID, startSec: T, server: 'default', pane: 'w27:pNS', cursor },
          hooks: { tab: () => undefined, tabDone: () => undefined, launch: () => undefined, nativeId: (id: string) => nativeIds.push(id) },
        },
      },
    });

    const events: HarnessEvent[] = [];
    const reader = (async () => {
      for await (const e of s.events) events.push(e);
    })();
    stops.push(async () => {
      await s.close('shutdown').catch(() => undefined);
      await reader.catch(() => undefined);
    });

    await waitFor(() =>
      events.some((e) => e.body.t === 'text.snapshot' && e.body.text.includes('later reply')) &&
      events.filter((e) => e.body.t === 'turn.completed').length === 2,
    );

    // Pre-park turn.started & command item were skipped (0 duplicates), while post-park events caught up
    expect(s.nativeId?.()).toBe(NEW_ID);
    expect(nativeIds).toContain(NEW_ID);
    expect(events.filter((e) => e.body.t === 'turn.started')).toHaveLength(1);
    expect(events.filter((e) => e.body.t === 'item.completed' && e.body.item.type === 'command')).toHaveLength(0);
    expect(events.some((e) => e.body.t === 'text.snapshot' && e.body.text.includes('post-park completion'))).toBe(true);
    expect(events.some((e) => e.body.t === 'text.snapshot' && e.body.text.includes('later reply'))).toBe(true);
  });

  it('PaneSession still ends with switched on a real /clear (no parkedJobId, no continued-in)', async () => {
    const base = tmp();
    const c = claudeDir(base);
    writeRawRegistry(c.dir, PID, {
      pid: PID,
      sessionId: OLD_ID,
      cwd: CWD,
      procStart: lstart(T),
      kind: 'interactive',
      entrypoint: 'cli',
      status: 'idle',
    });
    const oldPath = c.transcript(CWD, OLD_ID, []);

    const f = fakeHerdr({ agents: () => [{ pane_id: 'w27:pNS', agent: 'claude-code', agent_status: 'idle' }] });
    const harness = new PaneHarness('pane:claude', {
      settings: { herdr: 'auto', kinds: ['claude-code'], startTimeoutMs: 1000, default: 'headless', claudeConfigDirs: [c.dir], closeExitedMs: false, closeWaitMs: 1000, closeIdleMs: false, maxOpenTabs: false },
      herdr: new PaneHerdr({ exec: f.exec }),
      launcher: {} as LaunchServer,
      env: {},
      alive: (p) => p === PID,
      held: async () => [],
      pace: { pollMs: 15, shellMs: 200, reportMs: 1000, herdrMs: 20, runningMs: 15, idleMs: 25, moveMs: 500 },
    });
    stops.push(() => harness.dispose());

    const ended: string[] = [];
    const instance = { name: 'claude', kind: 'claude-code', env: {}, profiles: {}, options: {}, run: {}, launch: { configDir: c.dir }, module: {} as never, adapter: () => harness } as unknown as Instance;
    const s = await harness.open({
      sessionKey: 'b_real_clear',
      generation: 1,
      cwd: CWD,
      run: { harness: 'claude', model: '', profile: 'default' },
      options: {
        [PANE_OPTION]: {
          pane: { start: 'turn' },
          instance,
          follow: { nativeId: OLD_ID, pid: PID, startSec: T, server: 'default', pane: 'w27:pNS' },
          hooks: { tab: () => undefined, tabDone: () => undefined, launch: () => undefined, ended: (why: string) => ended.push(why) },
        },
      },
    });

    const events: HarnessEvent[] = [];
    const reader = (async () => {
      for await (const e of s.events) events.push(e);
    })();
    stops.push(async () => {
      await s.close('shutdown').catch(() => undefined);
      await reader.catch(() => undefined);
    });

    await waitFor(() => events.some((e) => e.body.t === 'session.bound'));
    appendFileSync(
      oldPath,
      [
        userPrompt('u-1', OLD_ID, 'hello', '2026-12-23T04:49:00.000Z', 'p1'),
        assistantText('a-1', OLD_ID, 'msg_1', 'hi', '2026-12-23T04:49:05.000Z'),
        turnDuration('sys-1', OLD_ID, 5000, '2026-12-23T04:49:06.000Z'),
      ]
        .map((x) => JSON.stringify(x))
        .join('\n') + '\n',
    );

    await waitFor(() => events.some((e) => e.body.t === 'turn.completed'));

    // Simulate real /clear: registry switches directly to NEW_ID without parkedJobId or continued-in
    writeRawRegistry(c.dir, PID, {
      pid: PID,
      sessionId: NEW_ID,
      cwd: CWD,
      procStart: lstart(T),
      kind: 'interactive',
      entrypoint: 'cli',
      status: 'idle',
    });

    await waitFor(() => ended.length > 0);
    expect(ended).toEqual(['switched']);
    expect(events.some((e) => e.body.t === 'notice' && e.body.message.includes(`switched to conversation ${NEW_ID}`))).toBe(true);
  });

  it('ObserveSession seamlessly continues across continued-in + parkedJobId and updates observer.adopted', async () => {
    const base = tmp();
    const c = claudeDir(base);
    writeRawRegistry(c.dir, PID, {
      pid: PID,
      sessionId: OLD_ID,
      cwd: CWD,
      procStart: lstart(T),
      kind: 'interactive',
      entrypoint: 'cli',
      status: 'busy',
    });
    const prefix = [
      userPrompt('u-1', OLD_ID, 'observed turn', '2026-12-23T04:49:00.000Z', 'p1'),
      assistantToolUse('a-1', OLD_ID, 'msg_1', 'toolu_1', '2026-12-23T04:49:05.000Z'),
      userToolResult('u-2', OLD_ID, 'toolu_1', 'ok', '2026-12-23T04:49:10.000Z'),
    ];
    const oldPath = c.transcript(CWD, OLD_ID, prefix);

    let parked = false;
    const ps = () =>
      psText([
        { pid: 100, ppid: 1, startSec: T - 100, command: '/Applications/iTerm.app/Contents/MacOS/iTerm2' },
        { pid: 200, ppid: 100, startSec: T - 50, command: '-zsh' },
        { pid: PID, ppid: 200, startSec: T, command: 'claude' },
        ...(parked
          ? [
              { pid: BG_PID - 2, ppid: PID, tty: null, startSec: T + 10, command: 'claude.exe daemon run --origin transient' },
              { pid: BG_PID - 1, ppid: BG_PID - 2, tty: null, startSec: T + 10, command: 'claude bg-pty-host --bg-pty-host /tmp/sock' },
              { pid: BG_PID, ppid: BG_PID - 1, tty: 'pts/20', startSec: T + 10, command: 'claude bg-spare --bg-spare /tmp/sock' },
            ]
          : []),
      ]);

    const observer = new Observer({ claudeConfigDirs: [c.dir], ps, herdr: 'off', scanMs: 25 });
    const harness = new ObserveHarness({
      name: 'observe-claude',
      observer,
      pace: { runningMs: 10, idleMs: 20, scanMs: 25 },
      alive: (p) => p === PID || (parked && p === BG_PID),
    });
    stops.push(() => harness.dispose());

    const s = await harness.open({
      sessionKey: 'b_obs_park',
      generation: 1,
      cwd: CWD,
      resume: OLD_ID,
      run: { harness: 'observe-claude', model: '', profile: 'default' },
      options: { [OBSERVE_CURSOR_OPTION]: undefined },
    });

    const events: HarnessEvent[] = [];
    const reader = (async () => {
      for await (const e of s.events) events.push(e);
    })();
    stops.push(async () => {
      await s.close('shutdown').catch(() => undefined);
      await reader.catch(() => undefined);
    });

    await waitFor(() => events.some((e) => e.body.t === 'item.completed' && e.body.item.type === 'command'));

    // Park the observed terminal
    parked = true;
    c.transcript(CWD, NEW_ID, [
      ...prefix,
      assistantText('a-2', NEW_ID, 'msg_2', 'observed post-park answer', '2026-12-23T04:49:35.000Z'),
      turnDuration('sys-1', NEW_ID, 35000, '2026-12-23T04:49:36.000Z'),
    ]);
    appendFileSync(oldPath, JSON.stringify(continuedIn(OLD_ID, NEW_ID, '2026-12-23T04:49:30.199Z')) + '\n');
    writeRawRegistry(c.dir, PID, {
      pid: PID,
      sessionId: OLD_ID,
      cwd: CWD,
      procStart: lstart(T),
      kind: 'interactive',
      entrypoint: 'cli',
      status: 'busy',
      parkedJobId: '32fe93e5',
    });
    writeRawRegistry(c.dir, BG_PID, {
      pid: BG_PID,
      sessionId: NEW_ID,
      cwd: CWD,
      procStart: lstart(T + 10),
      kind: 'bg',
      entrypoint: 'cli',
      jobId: '32fe93e5',
      status: 'idle',
    });

    await waitFor(() => events.some((e) => e.body.t === 'text.snapshot' && e.body.text.includes('observed post-park answer')));
    expect(s.nativeId?.()).toBe(NEW_ID);
    expect(observer.adopted.has(NEW_ID)).toBe(true);
    expect(observer.adopted.has(OLD_ID)).toBe(false);
    expect(events.filter((e) => e.body.t === 'turn.started')).toHaveLength(1);
    expect(events.filter((e) => e.body.t === 'item.completed' && e.body.item.type === 'command')).toHaveLength(1);
  });
});
