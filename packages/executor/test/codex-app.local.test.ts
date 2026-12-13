import { once } from 'node:events';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execCid, type HarnessEvent } from '@agents-io/protocol';
import { appThreads, codexAppPaths } from '../src/codex-app.js';
import { desktopBundle, desktopConnection, desktopLaunchArgs } from '../src/codex-app-cli.js';
import { Observer } from '../src/observe/observer.js';
import { INPUT_OPTION, ObserveHarness } from '../src/observe/session.js';
import { FakeHost, HOST_ID, bid, input, quietLog, run, setup, startExecutor } from './helpers.js';
import { psText } from './observe/helpers.js';

const id = '019ecd33-1276-7000-9714-cf7cd332131e';
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanups.reverse()) await close();
  cleanups.length = 0;
  vi.unstubAllEnvs();
});

async function desktop() {
  // sun_path on macOS is 104 bytes. The fixture owns this short, private home.
  const root = realpathSync(mkdtempSync('/tmp/aio-app-'));
  cleanups.push(() => rmSync(root, { force: true, recursive: true }));
  vi.stubEnv('HOME', root);
  const home = join(root, 'codex');
  const cwd = join(root, 'project');
  mkdirSync(join(home, 'sessions'), { recursive: true });
  mkdirSync(cwd);
  const server = { ...codexAppPaths(home), pid: 4139 };
  expect(server.stateDir.startsWith(root + '/')).toBe(true);
  mkdirSync(server.stateDir, { recursive: true, mode: 0o700 });
  const statePath = join(server.stateDir, 'server.json');
  writeFileSync(statePath, JSON.stringify(server));
  const path = join(home, 'sessions', `rollout-2026-01-01T00-00-00-${id}.jsonl`);
  const row = { pid: server.pid, ppid: 1, tty: null, startSec: 1_796_000_000, command: `codex app-server --listen unix://${server.socket}` };
  const line = (payload: object) => appendFileSync(path, JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload }) + '\n');
  function begin(turn_id: string, message: string) {
    line({ type: 'task_started', turn_id, turn_attribution: { turn_trigger: turn_id === 'second' ? null : 'composer' } });
    line({ type: 'item_completed', turn_id, item: { type: 'UserMessage', id: turn_id, content: [{ type: 'text', text: message }] } });
  }
  function complete(turn_id: string) {
    line({ type: 'task_complete', turn_id, last_agent_message: 'done' });
  }
  begin('first', 'one');
  complete('first');
  const thread = {
    id, source: 'vscode', originator: 'other-client', canAcceptDirectInput: true, threadSource: 'user',
    ephemeral: false, path, cwd, createdAt: row.startSec + 1, status: { type: 'idle' },
    name: 'never sent', preview: 'never sent',
  };
  const other = new Map<string, object>();
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const http = createServer();
  const wss = new WebSocketServer({ server: http });
  wss.on('connection', socket => socket.on('message', async raw => {
    const request = JSON.parse(raw.toString());
    if (request.id === undefined) return;
    const { method, params } = request;
    calls.push({ method, params });
    const result = (value: unknown) => socket.send(JSON.stringify({ id: request.id, result: value }));
    if (method === 'initialize') return result({ codexHome: home });
    if (method === 'thread/loaded/list') return result(params.cursor ? { data: [id, id] } : { data: [...other.keys()], nextCursor: 'more' });
    if (method === 'thread/read') return result({ thread: params.threadId === id ? thread : other.get(params.threadId) });
    if (method === 'turn/start') {
      if (params.input[0]?.text === 'drop receipt') return socket.close();
      // A server can flush the task and prompt before the response reaches the second client.
      begin('second', params.input[0].text);
      thread.status.type = 'active';
      await delay(60);
      return result({ turn: { id: 'second' } });
    }
    if (method === 'turn/interrupt') {
      line({ type: 'turn_aborted', turn_id: 'second', reason: 'interrupted' });
      thread.status.type = 'idle';
      return result({});
    }
    socket.send(JSON.stringify({ id: request.id, error: { code: -32601, message: method } }));
  }));
  http.listen(server.socket);
  await once(http, 'listening');
  chmodSync(server.socket, 0o600);
  cleanups.push(async () => {
    for (const s of wss.clients) s.terminate();
    wss.close();
    await new Promise<void>(resolve => http.close(() => resolve()));
  });
  const options = { codexHomes: [home], cwdRoots: [cwd], ps: () => psText([row]), herdr: 'off' as const };
  const observer = new Observer(options);
  const harness = new ObserveHarness({ name: 'observe-codex', kind: 'codex', observer, pace: { runningMs: 5, idleMs: 5 }, alive: () => true });
  cleanups.push(() => harness.dispose());
  return { server, row, thread, statePath, calls, other, observer, options, harness, begin, complete };
}

describe('Codex App on one local writer', () => {
  it('uses the bundled CLI and checks the real peer, even when LaunchServices reused an ordinary window', async () => {
    const bundle = desktopBundle(path => String(path).startsWith('/Applications/ChatGPT.app/'))!;
    expect(bundle.bin).toBe('/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex');
    expect(desktopBundle(path => String(path).startsWith('/Applications/Codex.app/') && !String(path).includes('codex-cli'))?.bin).toBe('/Applications/Codex.app/Contents/Resources/codex');
    const { server, row } = await desktop();
    const args = desktopLaunchArgs(bundle, server);
    expect(args).toContain(`CODEX_APP_SERVER_WS_URL=ws+unix://localhost${server.socket}:/rpc`);
    expect(args).toContain(`CODEX_HOME=${server.home}`);
    expect(args).not.toContain('-n');
    const app = { ...row, pid: 44, command: bundle.executable };
    expect(await desktopConnection(bundle, server, [row])).toBe('closed');
    expect(await desktopConnection(bundle, server, [row, app], async () => new Map())).toBe('unlinked');
    expect(await desktopConnection(bundle, server, [row, app], async () => new Map([[44, [server.pid]]]))).toBe('connected');
  });

  it('paginates and proves each loaded top-level conversation, respects roots and binding exclusions, publishes metadata only', async () => {
    const { observer, options, server, thread, other, calls } = await desktop();
    for (const [i, override] of [
      { ephemeral: true }, { parentThreadId: id }, { attachedToThreadId: id }, { canAcceptDirectInput: false },
      { threadSource: 'review' }, { source: { subAgent: 'review' } }, { status: { type: 'notLoaded' } },
    ].entries()) {
      const key = 'aux-' + i;
      const path = join(server.home, 'sessions', `rollout-${key}.jsonl`);
      writeFileSync(path, '');
      other.set(key, { ...thread, id: key, path, ...override });
    }
    other.set('wrong-id', thread);
    await observer.scan();
    expect(observer.entries()).toMatchObject([{ client: 'codex-app', harness: 'observe-codex', nativeId: id, conversationId: id, input: 'native', bound: true, state: 'idle', where: { mux: 'none', terminal: 'Codex App' } }]);
    expect(JSON.stringify(observer.entries())).not.toMatch(/never sent|app.sock|rollout-/);
    expect(calls.filter(c => c.method === 'thread/read' && c.params.threadId === id)).toHaveLength(1);
    expect(calls.every(c => ['initialize', 'thread/read', 'thread/loaded/list'].includes(c.method))).toBe(true);
    expect(await new Observer({ ...options, cwdRoots: [server.home] }).scan()).toHaveLength(0);
    const hidden = new Observer({ ...options, excluded: () => [`codex:${id}`] });
    expect(await hidden.scan()).toHaveLength(0);
    const holders = hidden.discovery.heldBy('codex', id);
    expect(holders).toMatchObject([{ pid: server.pid, where: { terminal: 'Codex App' } }]);
    expect(hidden.ownerAlive(holders[0]!.owner)).toBe(true);
    expect(await new Observer({ ...options, codexApp: 'off' }).scan()).toHaveLength(0);
    expect((await new Observer({ ...options, codexApp: 'read' }).scan())[0]?.entry.input).toBe('none');
    chmodSync(server.socket, 0o666);
    await expect(appThreads(server)).rejects.toThrow(/accessible to other users/);
  });

  it('waits for the same desktop writer after it unloads and resumes without a new pane or message', async () => {
    const { server, thread, options, begin, complete } = await desktop();
    const host = new FakeHost();
    cleanups.push(() => host.close());
    const s = setup(await host.ready(), {
      cwdRoots: [thread.cwd], defaultCwd: thread.cwd,
      observe: { codexHomes: [server.home], harnesses: ['codex'], herdr: 'off' },
    });
    cleanups.push(() => rmSync(s.base, { recursive: true, force: true }));
    const exec = await startExecutor({
      stateDir: s.stateDir, configPath: s.configPath, log: quietLog([]),
      observe: { ps: options.ps, scanMs: 65, alive: () => true, pace: { runningMs: 15, idleMs: 25, scanMs: 70 } },
    });
    cleanups.push(() => exec.stop());
    await host.hello();
    host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });
    const binding = bid('d');
    expect(await host.cmd({ cid: execCid.open(binding, 1, 1), n: 1, op: 'open', bid: binding, gen: 1, he: 1, harness: 'observe-codex', resume: id, run })).toMatchObject({ ok: true });
    const completed = () => host.evs(binding).filter(e => e.e.body.t === 'turn.completed').map(e => e.e.turnId);
    const declarations = () => host.evs(binding).flatMap(e => e.e.body.t === 'session.bound' ? [e.e.body.observe?.input] : []);
    await host.waitFor(() => completed().includes('o:first'));
    thread.status.type = 'notLoaded';
    await host.waitFor(() => declarations().includes('none'));
    const journal = exec.runtimes.get(HOST_ID)!.journal;
    expect(journal.bindings.get(binding)?.ended).toBeUndefined();
    expect(journal.panes.has(binding)).toBe(false);
    begin('third', 'back on the Mac');
    complete('third');
    thread.status.type = 'idle';
    await host.waitFor(() => completed().includes('o:third'));
    await host.waitFor(() => declarations().at(-1) === 'native');
    expect(completed()).toEqual(['o:first', 'o:third']);
    expect(declarations()).toEqual(['native', 'none', 'native']);
    expect(journal.bindings.get(binding)?.harness).toBe('observe-codex');
  });

  it('keeps one transcript across both clients, records the returned turn before replay and stops only that turn', async () => {
    const { harness, calls, begin, complete, thread, server, statePath } = await desktop();
    const steps: unknown[] = [];
    const s = await harness.open({ sessionKey: 'test', resume: id, run, options: { [INPUT_OPTION]: { step: (v: unknown) => steps.push(v) } } });
    const events: HarnessEvent[] = [];
    const drained = (async () => { for await (const e of s.events) events.push(e); })();
    const ends = () => events.filter(e => e.body.t === 'turn.completed').map(e => e.turnId);
    await vi.waitFor(() => expect(ends()).toEqual(['o:first']));
    expect(events[0]?.body).toMatchObject({ t: 'session.bound', observe: { client: 'codex-app', input: 'native', interrupt: 'native', answers: 'none' } });
    await s.startTurn('host-turn', [input('input-2', 'two')]);
    await vi.waitFor(() => expect(events.some(e => e.body.t === 'input.consumed' && e.turnId === 'host-turn')).toBe(true));
    expect(steps).toMatchObject([{ step: 'intent', nativeRpc: true }, { step: 'res', nativeTurn: 'o:second', turnId: 'host-turn' }]);
    expect(calls.filter(c => c.method === 'turn/start')).toEqual([{ method: 'turn/start', params: { threadId: id, input: [{ type: 'text', text: 'two', text_elements: [] }] } }]);
    await s.interrupt('stale');
    await s.interrupt('host-turn');
    expect(calls.filter(c => c.method === 'turn/interrupt')).toEqual([{ method: 'turn/interrupt', params: { threadId: id, turnId: 'second' } }]);
    begin('third', 'three');
    complete('third');
    await vi.waitFor(() => expect(ends()).toEqual(['o:first', 'host-turn', 'o:third']));
    expect(events.flatMap(e => e.body.t === 'item.completed' && e.body.item.type === 'user_message' ? [e.body.item.title] : [])).toEqual(['one', 'two', 'three']);
    await expect(s.startTurn('no-receipt', [input('uncertain', 'drop receipt')])).rejects.toMatchObject({ code: 'delivery_unconfirmed' });
    expect(steps.at(-1)).toMatchObject({ step: 'res', turnId: 'no-receipt', state: 'unconfirmed' });
    thread.status.type = 'notLoaded';
    await expect(s.startTurn('wrong', [input('missing', 'skip')])).rejects.toMatchObject({ code: 'input_unavailable' });
    thread.status.type = 'idle';
    writeFileSync(statePath, JSON.stringify({ ...server, pid: 9999 }));
    await expect(s.startTurn('stale', [input('stale', 'skip')])).rejects.toMatchObject({ code: 'input_unavailable' });
    await s.close('detached');
    await drained;
    expect(calls.filter(c => c.method.startsWith('turn/'))).toHaveLength(3);
  });
});
