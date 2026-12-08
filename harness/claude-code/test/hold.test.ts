import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HarnessEvent, HarnessOpenArgs } from '@agents-io/protocol';
import { ClaudeCodeHarness } from '../src/adapter.js';
import {
  HoldConnection,
  HoldProcessClient,
  assertPrivateHoldSocket,
  loadHoldTurnSnapshot,
  saveHoldTurnSnapshot,
  stopOwnHoldDaemon,
} from '../src/hold-client.js';
import { HoldDaemon } from '../src/hold-daemon.js';
import { HOLD_PROTOCOL_VERSION, isControlRequestFrame, type HoldReattachOkFrame } from '../src/hold-protocol.js';
import { AsyncQueue } from '../src/queue.js';
import { ClaudeCodeSession, defaultProfile } from '../src/session.js';
import type { QueryLike, SDKUserMessage } from '../src/types.js';
import { FakeQuery, bodies, collectUntil, input, isTurnCompleted, sdk } from './fake-query.js';

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

function makePrivDir(prefix: string): string {
  // Keep path short for macOS Unix socket sun_path limit (~104 bytes).
  const d = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(d, 0o700);
  dirs.push(d);
  return d;
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // best-effort cleanup
    }
  }
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

async function waitFor<T>(what: string, pred: () => T | false | undefined | Promise<T | false | undefined>, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function makeFakeCliScript(dir: string): string {
  const script = join(dir, 'fake-claude.mjs');
  writeFileSync(
    script,
    `#!/usr/bin/env node
import readline from 'node:readline';

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  process.stdout.write('2.1.291 (Claude Code)\\n');
  process.exit(0);
}

const resumeArg = argv.find((a) => a.startsWith('--resume='))?.slice('--resume='.length)
  ?? (argv.includes('--resume') ? argv[argv.indexOf('--resume') + 1] : undefined);
const sessionIdArg = argv.find((a) => a.startsWith('--session-id='))?.slice('--session-id='.length)
  ?? (argv.includes('--session-id') ? argv[argv.indexOf('--session-id') + 1] : 'sess-hold-1');
const sessionId = resumeArg ?? sessionIdArg;

let seq = 0;
let initialized = false;
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let pendingFinishTimer = null;

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
    write({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: msg.request_id,
        response: {
          commands: [],
          output_style: 'default',
          available_output_styles: ['default'],
          models: [],
          account: {},
          pending_permission_requests: [],
          pending_user_dialog_requests: [],
        },
      },
    });
    if (!initialized) {
      initialized = true;
      write({
        type: 'system',
        subtype: 'init',
        session_id: sessionId,
        uuid: 'init-' + (++seq),
        claude_code_version: '2.1.291',
        cwd: process.cwd(),
        tools: [],
        mcp_servers: [],
        model: 'haiku',
        permissionMode: 'default',
        slash_commands: [],
        output_style: 'default',
        skills: [],
        plugins: [],
        apiKeySource: 'none',
      });
    }
    return;
  }

  if (msg.type === 'control_request' && msg.request?.subtype === 'mcp_set_servers') {
    write({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: msg.request_id,
        response: { added: Object.keys(msg.request.servers ?? {}), removed: [], errors: {} },
      },
    });
    return;
  }

  if (msg.type === 'user') {
    const blocks = msg.message?.content ?? [];
    const text = Array.isArray(blocks) ? blocks.map((b) => b.text ?? '').join(' ') : String(blocks);
    const delayMs = text.includes('HOLD_SLOW') ? 400 : 10;
    write({
      type: 'assistant',
      message: { id: 'm-' + (++seq), role: 'assistant', content: [{ type: 'text', text: 'working:' + text }] },
      parent_tool_use_id: null,
      uuid: 'asst-' + seq,
      session_id: sessionId,
    });
    pendingFinishTimer = setTimeout(() => {
      write({
        type: 'result',
        subtype: 'success',
        is_error: false,
        duration_ms: delayMs,
        duration_api_ms: 5,
        num_turns: 1,
        result: 'reply:' + (resumeArg ? 'resumed=' + resumeArg + ':' : '') + text,
        stop_reason: 'end_turn',
        total_cost_usd: 0.001,
        usage: { input_tokens: 1, output_tokens: 1 },
        modelUsage: {},
        permission_denials: [],
        errors: [],
        user_message_uuids: msg.uuid ? [msg.uuid] : [],
        user_message_uuid: msg.uuid,
        uuid: 'res-' + (++seq),
        session_id: sessionId,
      });
    }, delayMs);
  }
});

process.on('SIGTERM', () => {
  if (pendingFinishTimer) clearTimeout(pendingFinishTimer);
  process.exit(0);
});
`,
    { mode: 0o755 },
  );
  return script;
}

describe('aio-hold Unix-socket supervisor & HoldProcessClient (#RS-3)', () => {
  it('enforces 0700 dir / 0600 socket permissions, passes env over socket only, and scrubs CLAUDE_CODE_RESUME_INTERRUPTED_TURN #RS-3 #SE-1', async () => {
    const dir = makePrivDir('aio-hd-');
    const sock = join(dir, 'hold.sock');
    const daemon = new HoldDaemon({ socketPath: sock });
    await daemon.start();
    cleanups.push(() => daemon.stop({ killWorkers: true }));

    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    expect(() => assertPrivateHoldSocket(sock)).not.toThrow();

    // Loosen permissions -> assertPrivateHoldSocket must reject.
    chmodSync(sock, 0o644);
    expect(() => assertPrivateHoldSocket(sock)).toThrow(/accessible to other users/);
    chmodSync(sock, 0o600);

    const conn = await HoldConnection.connect(sock);
    cleanups.push(() => conn.destroy());
    const hello = await conn.hello('test-client');
    expect(hello.t).toBe('hello.ok');
    expect(hello.holdPid).toBe(process.pid);
    expect(hello.workers).toEqual([]);

    const lines: string[] = [];
    let exited = false;
    conn.onPush((f) => {
      if (f.t === 'stdout') lines.push(f.data);
      if (f.t === 'exit') exited = true;
    });

    const spawned = await conn.request({
      t: 'spawn',
      holdId: 'w-env',
      sessionId: 's-env',
      command: process.execPath,
      args: [
        '-e',
        'console.log(JSON.stringify({ secret: process.env.MY_HOLD_SECRET, resumeTurn: process.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN ?? null }))',
      ],
      env: {
        ...process.env,
        MY_HOLD_SECRET: 'sock-only-secret',
        CLAUDE_CODE_RESUME_INTERRUPTED_TURN: '1',
      } as Record<string, string>,
    });
    expect(spawned.t).toBe('spawn.ok');

    await waitFor('env check worker exit', () => exited);
    expect(JSON.parse(lines[0]!)).toEqual({ secret: 'sock-only-secret', resumeTurn: null });
  });

  it('bounds stdout ring buffer with gap detection, enforces epoch fencing, and retains exited workers for exitGraceMs #RS-3', async () => {
    const dir = makePrivDir('aio-hr-');
    const sock = join(dir, 'hold.sock');
    const daemon = new HoldDaemon({ socketPath: sock, ringMaxBytes: 1024, ringMaxLines: 3, exitGraceMs: 250 });
    await daemon.start();
    cleanups.push(() => daemon.stop({ killWorkers: true }));

    const c1 = await HoldConnection.connect(sock);
    cleanups.push(() => c1.destroy());
    await c1.hello('c1');

    const spawned = await c1.request<{ t: 'spawn.ok'; holdId: string; pid: number; epoch: number }>({
      t: 'spawn',
      holdId: 'w-ring',
      sessionId: 's-ring',
      command: process.execPath,
      args: [
        '-e',
        `
        for (let i = 1; i <= 5; i++) console.log(JSON.stringify({ n: i }));
        process.stdin.resume();
        process.stdin.on('data', (d) => {
          const s = d.toString().trim();
          if (s === 'exit') process.exit(0);
          console.log(JSON.stringify({ echo: s }));
        });
        `,
      ],
    });
    expect(spawned.epoch).toBe(1);

    await waitFor('5 lines produced', () => (daemon.listWorkers()[0]?.lastSeq ?? 0) >= 5);

    // Client 2 reattaches from afterSeq=0 -> lines 1..2 evicted (ringMaxLines=3 keeps 3..5) => gap=true!
    const c2 = await HoldConnection.connect(sock);
    cleanups.push(() => c2.destroy());
    await c2.hello('c2');
    const r2 = await c2.request<HoldReattachOkFrame>({ t: 'reattach', holdId: 'w-ring', afterSeq: 0 });
    expect(r2.epoch).toBe(2);
    expect(r2.alive).toBe(true);
    expect(r2.gap).toBe(true);
    expect(r2.buffered.map((b) => b.seq)).toEqual([3, 4, 5]);

    // Stale writer (c1 with epoch 1) is fenced with stale_epoch!
    await expect(
      c1.request({ t: 'stdin', holdId: 'w-ring', epoch: 1, data: 'stale\n' }),
    ).rejects.toMatchObject({ code: 'stale_epoch' });
    await expect(
      c1.request({ t: 'kill', holdId: 'w-ring', epoch: 1, signal: 'SIGTERM' }),
    ).rejects.toMatchObject({ code: 'stale_epoch' });

    // Current writer (c2 with epoch 2) succeeds and afterSeq=3 reattach has gap=false!
    c2.sendRaw({ t: 'stdin', holdId: 'w-ring', epoch: 2, data: 'exit\n' });
    await waitFor('worker exited', () => daemon.listWorkers()[0]?.alive === false);

    // Exited worker remains reattachable during exitGraceMs.
    const c3 = await HoldConnection.connect(sock);
    cleanups.push(() => c3.destroy());
    await c3.hello('c3');
    const r3 = await c3.request<HoldReattachOkFrame>({ t: 'reattach', holdId: 'w-ring', afterSeq: 3 });
    expect(r3.alive).toBe(false);
    expect(r3.exitCode).toBe(0);
    expect(r3.gap).toBe(false);
    expect(r3.buffered.map((b) => b.seq)).toEqual([4, 5]);

    // After exitGraceMs expires, exited worker is purged.
    await waitFor('worker purged after grace TTL', () => daemon.listWorkers().length === 0, 2000);
    await expect(
      c3.request({ t: 'reattach', holdId: 'w-ring', afterSeq: 0 }),
    ).rejects.toMatchObject({ code: 'unknown_worker' });
  });

  it('HoldProcessClient detached mode traps: detach() sets killed=true and turns stdin.write/stdin.end/kill/signal into no-ops while keeping child alive #RS-3', async () => {
    const dir = makePrivDir('aio-ht-');
    const sock = join(dir, 'hold.sock');
    const daemon = new HoldDaemon({ socketPath: sock });
    await daemon.start();
    cleanups.push(() => daemon.stop({ killWorkers: true }));

    const conn = await HoldConnection.connect(sock);
    cleanups.push(() => conn.destroy());
    await conn.hello('c1');

    const ac = new AbortController();
    const client = HoldProcessClient.createForSpawn(conn, 'w-detach', 's-detach', {
      command: process.execPath,
      args: ['-e', 'process.stdin.resume(); console.log("ready"); setInterval(() => {}, 1000);'],
      env: process.env as Record<string, string>,
      signal: ac.signal,
    });

    await waitFor('spawn ready', () => client.epoch === 1 && client.pid !== undefined);
    expect(client.killed).toBe(false);

    // Detach BEFORE SDK close/abort traps run.
    client.detach();
    expect(client.detached).toBe(true);
    expect(client.killed).toBe(true);

    // All SDK kill/EOF traps must be harmless no-ops.
    expect(() => client.stdin.write('should-not-write\n')).not.toThrow();
    expect(() => client.stdin.end()).not.toThrow();
    expect(client.kill('SIGKILL')).toBe(true);
    ac.abort(new Error('sdk close abort'));

    await new Promise((r) => setTimeout(r, 100));
    const workers = daemon.listWorkers();
    expect(workers).toHaveLength(1);
    expect(workers[0]!.alive).toBe(true);
  });

  it('HoldProcessClient alive:false drain-before-exit filters buffered control_request, absorbs stdin.write, drains stdout to EOF, and only then sets exitCode & emits exit #RS-3', async () => {
    const dir = makePrivDir('aio-hd2-');
    const sock = join(dir, 'hold.sock');
    const daemon = new HoldDaemon({ socketPath: sock, exitGraceMs: 60_000 });
    await daemon.start();
    cleanups.push(() => daemon.stop({ killWorkers: true }));

    const c1 = await HoldConnection.connect(sock);
    cleanups.push(() => c1.destroy());
    await c1.hello('c1');

    const controlReqLine = JSON.stringify({
      type: 'control_request',
      request_id: 'old-perm-1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tu-old', input: { command: 'ls' } },
    });
    const assistantLine = JSON.stringify({
      type: 'assistant',
      message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'done while down' }] },
      parent_tool_use_id: null,
      uuid: 'u-asst-1',
      session_id: 's-down',
    });
    const resultLine = JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'done while down',
      uuid: 'u-res-1',
      session_id: 's-down',
    });

    expect(isControlRequestFrame(controlReqLine)).toBe(true);
    expect(isControlRequestFrame(assistantLine)).toBe(false);

    await c1.request({
      t: 'spawn',
      holdId: 'w-exited',
      sessionId: 's-down',
      command: process.execPath,
      args: [
        '-e',
        `console.log(${JSON.stringify(assistantLine)}); console.log(${JSON.stringify(controlReqLine)}); console.log(${JSON.stringify(resultLine)}); process.exit(0);`,
      ],
    });
    await waitFor('worker exited with buffered lines', () => daemon.listWorkers()[0]?.alive === false);
    c1.destroy();

    const c2 = await HoldConnection.connect(sock);
    cleanups.push(() => c2.destroy());
    await c2.hello('c2');
    const ok = await c2.request<HoldReattachOkFrame>({ t: 'reattach', holdId: 'w-exited', afterSeq: 0 });
    expect(ok.alive).toBe(false);
    expect(ok.exitCode).toBe(0);
    expect(ok.buffered).toHaveLength(3);

    const client = HoldProcessClient.createForReattach(c2, ok, 0);

    // Before draining stdout: exitCode & signalCode MUST remain null, and stdin.write() MUST absorb silently.
    expect(client.exitCode).toBeNull();
    expect(client.signalCode).toBeNull();
    let exitEvent: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    client.on('exit', (code, signal) => {
      exitEvent = { code, signal };
    });

    let stdinError: Error | undefined;
    client.stdin.on('error', (e) => (stdinError = e));
    await new Promise<void>((resolve) =>
      client.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'init-1', request: { subtype: 'initialize' } }) + '\n', () => resolve()),
    );
    expect(stdinError).toBeUndefined();
    expect(exitEvent).toBeUndefined();

    // Drain stdout to EOF: control_request is filtered out, assistant + result delivered, exit fires ONLY after EOF.
    let rawOut = '';
    for await (const chunk of client.stdout) {
      expect(exitEvent).toBeUndefined();
      rawOut += String(chunk);
    }
    const drainedLines = rawOut.trim().split('\n').map((l) => JSON.parse(l) as { type: string });
    expect(drainedLines.map((d) => d.type)).toEqual(['assistant', 'result']);
    expect(exitEvent).toEqual({ code: 0, signal: null });
    expect(client.exitCode).toBe(0);
    expect(client.signalCode).toBeNull();
  });

  it('ClaudeCodeSession adoption emits session.bound then turn.adopted before replay, deduplicates seenMessageUuids/seenToolUseIds, skips reinitialize on construction, and refreshes MCP via setMcpServers after initialize #RS-3', async () => {
    const dir = makePrivDir('aio-hs-');
    const prompt = new AsyncQueue<SDKUserMessage>();
    const args: HarnessOpenArgs = {
      sessionKey: 's:adopt-unit',
      generation: 2,
      cwd: dir,
      resume: 'sess-adopt-1',
      run: { model: 'haiku', profile: 'default' },
      mcp: { url: 'http://127.0.0.1:44444/mcp', token: 'fresh-tok-2', transport: 'http' },
    };

    const refreshMcpServers = {
      user_srv: { type: 'http' as const, url: 'http://127.0.0.1:9999/mcp' },
      agents_io: {
        type: 'http' as const,
        url: 'http://127.0.0.1:44444/mcp',
        headers: { Authorization: 'Bearer fresh-tok-2' },
        alwaysLoad: true,
      },
    };

    const session = new ClaudeCodeSession({
      args,
      options: {},
      profile: defaultProfile('default'),
      sessionId: 'sess-adopt-1',
      prompt,
      stderrTail: () => '',
      adopt: {
        version: 1,
        holdId: 'hold-1',
        sessionKey: 's:adopt-unit',
        nativeSessionId: 'sess-adopt-1',
        turnId: 't-adopt-1',
        inputIds: ['in-1'],
        pendingMessages: { 'user-uuid-1': ['in-1'] },
        run: args.run,
        lastSeq: 5,
        seenMessageUuids: ['asst-dup-1'],
        seenToolUseIds: ['tu-dup-1'],
        seenToolResultIds: ['tu-dup-1'],
        updatedAt: Date.now(),
      },
      hold: {
        holdId: 'hold-1',
        stateDir: dir,
        refreshMcpServers,
      },
    });

    let resolveInit!: () => void;
    const initP = new Promise<void>((r) => (resolveInit = r));
    const baseQ = new FakeQuery(prompt, {});
    const setMcpCalls: unknown[] = [];
    let reinitCalls = 0;
    const q: QueryLike = Object.assign(baseQ, {
      initializationResult: () => initP as ReturnType<NonNullable<QueryLike['initializationResult']>>,
      setMcpServers: async (servers: Record<string, unknown>) => {
        setMcpCalls.push(servers);
        return { added: Object.keys(servers), removed: [], errors: {} };
      },
      reinitialize: async () => {
        reinitCalls += 1;
        return {} as Awaited<ReturnType<NonNullable<QueryLike['reinitialize']>>>;
      },
    });

    session.attach(q);

    // Must NOT call reinitialize() immediately after new Query() on restart (Invariant 4).
    expect(reinitCalls).toBe(0);
    // Must NOT call setMcpServers before initialization resolves.
    expect(setMcpCalls).toHaveLength(0);

    resolveInit();
    await waitFor('setMcpServers called after initialize', () => setMcpCalls.length === 1);
    expect(setMcpCalls[0]).toEqual(refreshMcpServers);

    // Exposes reinitialize() for in-process mid-session reconnects.
    await session.reinitialize();
    expect(reinitCalls).toBe(1);

    // Replay duplicate assistant uuid, duplicate tool_use id, duplicate tool_result id, then fresh assistant + result.
    baseQ.push(
      { ...sdk.text('m-dup', 'already seen text'), uuid: 'asst-dup-1' },
      { ...sdk.toolUse('tu-dup-1', 'Bash', { command: 'echo dup' }), uuid: 'asst-tu-dup' },
      sdk.toolResult('tu-dup-1', 'dup output'),
      { ...sdk.toolUse('tu-new-2', 'Bash', { command: 'echo new' }), uuid: 'asst-tu-new' },
      sdk.toolResult('tu-new-2', 'new output'),
      sdk.result({ uuids: ['user-uuid-1'], result: 'final adopted answer' }),
    );

    const itEv = session.events[Symbol.asyncIterator]();
    const evs: HarnessEvent[] = await collectUntil(itEv, isTurnCompleted);

    // session.bound then turn.adopted emitted BEFORE any replayed frames!
    expect(evs[0]!.body).toMatchObject({ t: 'session.bound', nativeId: 'sess-adopt-1' });
    expect(evs[1]!.body).toMatchObject({ t: 'turn.adopted', turnId: 't-adopt-1', inputIds: ['in-1'] });

    // Duplicates suppressed: only tu-new-2 appears in item.started & item.completed; 'already seen text' never re-emitted.
    expect(bodies(evs, 'item.started').map((b) => b.item.itemId)).toEqual(['tu-new-2']);
    expect(bodies(evs, 'item.completed').map((b) => b.item.itemId)).toEqual(['tu-new-2']);
    expect(bodies(evs, 'text.snapshot').some((b) => b.text.includes('already seen text'))).toBe(false);
    expect(bodies(evs, 'input.consumed')).toEqual([{ t: 'input.consumed', inputIds: ['in-1'], turnId: 't-adopt-1' }]);
    expect(bodies(evs, 'turn.completed')).toEqual([expect.objectContaining({ turnId: 't-adopt-1', status: 'completed' })]);

    await session.close('done');
  });

  it('ClaudeCodeHarness with hold enabled (spawn: own) detaches cleanly, reattaches across instances, and falls back cleanly when aio-hold dies #RS-3', async () => {
    const dir = makePrivDir('aio-ha-');
    const stateDir = makePrivDir('aio-hsd-');
    const cli = makeFakeCliScript(dir);
    cleanups.push(() => {
      stopOwnHoldDaemon(stateDir);
    });

    // Plain stdio (hold omitted) does NOT adopt or detach.
    const plain = new ClaudeCodeHarness({ claudePath: cli });
    expect(plain.adopts).toBe(false);
    expect(plain.detach).toBeUndefined();

    // Hold enabled: adopts=true and detach is defined.
    const h1 = new ClaudeCodeHarness({
      claudePath: cli,
      hold: { enabled: true, spawn: 'own', stateDir, exitGraceMs: 60_000 },
    });
    expect(h1.adopts).toBe(true);
    expect(typeof h1.detach).toBe('function');

    const openArgs: HarnessOpenArgs = {
      sessionKey: 's:hold-h1',
      generation: 1,
      cwd: dir,
      run: { model: 'haiku', profile: 'default' },
    };
    const s1 = await h1.open(openArgs);
    const nativeId = s1.nativeId()!;
    const it1 = s1.events[Symbol.asyncIterator]();
    await s1.startTurn('turn-h1', [input('in-h1', 'HOLD_SLOW hello')]);

    // Wait until the held CLI actually received the user prompt and emitted partial output (snapshot persisted).
    await collectUntil(it1, (e) => e.body.t === 'text.snapshot');
    await waitFor('hold snapshot persisted', () => loadHoldTurnSnapshot(stateDir, nativeId));
    expect(loadHoldTurnSnapshot(stateDir, nativeId)?.turnId).toBe('turn-h1');

    // Graceful detach: held CLI keeps running, snapshot stays on disk.
    await h1.detach!();
    expect(loadHoldTurnSnapshot(stateDir, nativeId)?.turnId).toBe('turn-h1');

    // Second harness instance reattaches to the same aio-hold & adopts turn-h1!
    const h2 = new ClaudeCodeHarness({
      claudePath: cli,
      hold: { enabled: true, spawn: 'own', stateDir, exitGraceMs: 60_000 },
    });
    const s2 = await h2.open({ ...openArgs, generation: 2, resume: nativeId });
    const evs2 = await collectUntil(s2.events[Symbol.asyncIterator](), isTurnCompleted);
    expect(evs2[0]!.body).toMatchObject({ t: 'session.bound', nativeId });
    expect(evs2[1]!.body).toMatchObject({ t: 'turn.adopted', turnId: 'turn-h1', inputIds: ['in-h1'] });
    expect(bodies(evs2, 'turn.completed')).toEqual([expect.objectContaining({ turnId: 'turn-h1', status: 'completed' })]);
    // Snapshot cleaned up after turn completion.
    expect(loadHoldTurnSnapshot(stateDir, nativeId)).toBeUndefined();
    await s2.close('done');

    // Fallback test: stop aio-hold while a stale snapshot exists -> open cleans snapshot, does NOT emit turn.adopted, resumes fresh CLI.
    stopOwnHoldDaemon(stateDir);
    await waitFor('aio-hold stopped', () => !existsSync(join(stateDir, 'hold.sock')));
    saveHoldTurnSnapshot(stateDir, {
      version: 1,
      holdId: 'dead-hold-id',
      sessionKey: 's:hold-h1',
      nativeSessionId: nativeId,
      turnId: 'turn-dead-1',
      inputIds: ['in-dead-1'],
      lastSeq: 1,
      seenMessageUuids: [],
      seenToolUseIds: [],
      updatedAt: Date.now(),
    });

    const h3 = new ClaudeCodeHarness({
      claudePath: cli,
      hold: { enabled: true, spawn: 'own', stateDir, exitGraceMs: 60_000 },
    });
    const s3 = await h3.open({ ...openArgs, generation: 3, resume: nativeId });
    expect(loadHoldTurnSnapshot(stateDir, nativeId)).toBeUndefined();
    const it3 = s3.events[Symbol.asyncIterator]();
    const first = (await it3.next()).value!;
    expect(first.body).toMatchObject({ t: 'session.bound', nativeId });

    await s3.startTurn('turn-after-dead', [input('in-after', 'follow up')]);
    const rest3 = await collectUntil(it3, isTurnCompleted);
    expect(bodies(rest3, 'turn.adopted')).toEqual([]);
    expect(bodies(rest3, 'text.snapshot').at(-1)?.text).toContain(`resumed=${nativeId}`);
    await s3.close('done');
    stopOwnHoldDaemon(stateDir);
  }, 25_000);

  it('does not eagerly advance persisted lastSeq on socket arrival when assistant + result arrive in one chunk, so crash after assistant snapshot replays result on reattach #RS-3', async () => {
    const dir = makePrivDir('aio-hp0-');
    const stateDir = makePrivDir('aio-hp0s-');
    const sock = join(stateDir, 'hold.sock');
    const daemon = new HoldDaemon({ socketPath: sock, exitGraceMs: 60_000 });
    await daemon.start();
    cleanups.push(() => daemon.stop({ killWorkers: true }));

    const c1 = await HoldConnection.connect(sock);
    cleanups.push(() => c1.destroy());
    await c1.hello('c1');

    const asstMsg = {
      type: 'assistant',
      message: { id: 'm-chunk-1', role: 'assistant', content: [{ type: 'text', text: 'chunk text' }] },
      parent_tool_use_id: null,
      uuid: 'u-chunk-asst',
      session_id: 'sess-chunk-1',
    };
    const resMsg = {
      type: 'result',
      subtype: 'success',
      is_error: false,
      duration_ms: 10,
      duration_api_ms: 5,
      num_turns: 1,
      result: 'chunk final answer',
      stop_reason: 'end_turn',
      total_cost_usd: 0.001,
      usage: { input_tokens: 1, output_tokens: 1 },
      modelUsage: {},
      permission_denials: [],
      errors: [],
      user_message_uuids: ['u-user-1'],
      user_message_uuid: 'u-user-1',
      uuid: 'u-chunk-res',
      session_id: 'sess-chunk-1',
    };

    // Spawn worker that writes assistant (seq 1) and result (seq 2) in ONE single stdout write, then stays alive.
    const client1 = HoldProcessClient.createForSpawn(c1, 'w-chunk', 'sess-chunk-1', {
      command: process.execPath,
      args: [
        '-e',
        `process.stdout.write(${JSON.stringify(`${JSON.stringify(asstMsg)}\n${JSON.stringify(resMsg)}\n`)}); process.stdin.resume();`,
      ],
      env: process.env as Record<string, string>,
      signal: new AbortController().signal,
    });

    // Wait until BOTH seq 1 (assistant) and seq 2 (result) have arrived at HoldProcessClient from the socket.
    await waitFor('both lines received on socket', () => client1.latestReceivedSeq === 2);

    // P0 invariant: committedSeq MUST NOT eagerly jump to 2 on socket arrival!
    expect(client1.committedSeq).toBe(0);
    expect(client1.lastSeq).toBe(0);

    // Simulate ClaudeCodeSession handling ONLY assistant (seq 1), persisting snapshot, then crashing BEFORE result (seq 2).
    const prompt1 = new AsyncQueue<SDKUserMessage>();
    const q1 = new FakeQuery(prompt1, {});
    const args: HarnessOpenArgs = {
      sessionKey: 's:chunk',
      generation: 1,
      cwd: dir,
      resume: 'sess-chunk-1',
      run: { model: 'haiku', profile: 'default' },
    };
    const s1 = new ClaudeCodeSession({
      args,
      options: {},
      profile: defaultProfile('default'),
      sessionId: 'sess-chunk-1',
      prompt: prompt1,
      stderrTail: () => '',
      hold: { holdId: 'w-chunk', stateDir },
    });
    s1.setHoldClient(client1);
    s1.attach(q1);
    const it1 = s1.events[Symbol.asyncIterator]();
    await s1.startTurn('turn-chunk-1', [input('in-chunk-1', 'go')]);

    // Deliver ONLY assistant (seq 1) to ClaudeCodeSession; result (seq 2) is NOT yet processed.
    q1.push(asstMsg);
    await collectUntil(it1, (e) => e.body.t === 'text.snapshot');

    const snapAfterAsst = loadHoldTurnSnapshot(stateDir, 'sess-chunk-1')!;
    expect(snapAfterAsst).toBeDefined();
    // Persisted lastSeq MUST be 1 (assistant's seq), NEVER 2 (result's seq)!
    expect(snapAfterAsst.lastSeq).toBe(1);
    expect(snapAfterAsst.seenMessageUuids).toContain('u-chunk-asst');

    // Simulate SIGKILL (destroy socket without clean close, leaving worker alive in aio-hold).
    c1.destroy();

    // Reattach using persisted lastSeq=1 -> aio-hold MUST replay seq 2 (result)!
    const c2 = await HoldConnection.connect(sock);
    cleanups.push(() => c2.destroy());
    await c2.hello('c2');
    const reattached = await c2.request<HoldReattachOkFrame>({
      t: 'reattach',
      holdId: snapAfterAsst.holdId,
      afterSeq: snapAfterAsst.lastSeq,
    });
    expect(reattached.gap).toBe(false);
    expect(reattached.buffered).toHaveLength(1);
    expect(reattached.buffered[0]!.seq).toBe(2);
    expect(JSON.parse(reattached.buffered[0]!.data)).toMatchObject({ type: 'result', uuid: 'u-chunk-res' });

    // Clean up held worker.
    c2.sendRaw({ t: 'kill', holdId: 'w-chunk', epoch: reattached.epoch, signal: 'SIGTERM' });
    await waitFor('chunk worker exited', () => daemon.listWorkers()[0]?.alive === false);
  });

  it('withdraws unconfirmed open requests on reattach after initialize and during alive:false drain #RS-3 #RQ-2', async () => {
    const dir = makePrivDir('aio-hu-');
    const args: HarnessOpenArgs = {
      sessionKey: 's:unconfirmed',
      generation: 2,
      cwd: dir,
      resume: 'sess-unconfirmed-1',
      run: { model: 'haiku', profile: 'default' },
    };

    // Case 1: initialize confirms 'req-live' via canUseTool, does NOT confirm 'req-gone' -> 'req-gone' withdrawn!
    const prompt1 = new AsyncQueue<SDKUserMessage>();
    const s1 = new ClaudeCodeSession({
      args,
      options: {},
      profile: defaultProfile('default'),
      sessionId: 'sess-unconfirmed-1',
      prompt: prompt1,
      stderrTail: () => '',
      adopt: {
        version: 1,
        holdId: 'hold-u1',
        sessionKey: 's:unconfirmed',
        nativeSessionId: 'sess-unconfirmed-1',
        turnId: 't-u1',
        inputIds: ['in-u1'],
        openRequestIds: ['req-live', 'req-gone'],
        lastSeq: 3,
        seenMessageUuids: [],
        seenToolUseIds: [],
        updatedAt: Date.now(),
      },
      hold: { holdId: 'hold-u1', stateDir: dir },
    });

    let resolveInit!: () => void;
    const initP = new Promise<void>((r) => (resolveInit = r));
    const baseQ1 = new FakeQuery(prompt1, {});
    const q1: QueryLike = Object.assign(baseQ1, {
      initializationResult: () => initP as ReturnType<NonNullable<QueryLike['initializationResult']>>,
    });
    s1.attach(q1);

    // Mirror sdk.mjs: synchronous redelivery of 'req-live' alongside resolving initialize.
    const liveAc = new AbortController();
    const livePerm = s1.canUseTool('Bash', { command: 'echo live' }, {
      signal: liveAc.signal,
      toolUseID: 'tu-live',
      requestId: 'req-live',
    });
    resolveInit();

    const it1 = s1.events[Symbol.asyncIterator]();
    const evs1 = await collectUntil(it1, (e) => e.body.t === 'request.resolved' && e.body.requestId === 'req-gone');
    expect(bodies(evs1, 'request.resolved')).toEqual([
      { t: 'request.resolved', requestId: 'req-gone', decision: null, by: 'runtime_cancelled', reason: 'host_restarted' },
    ]);
    // 'req-live' remains open and answerable!
    await s1.respond('req-live', { kind: 'allow_once' });
    await expect(livePerm).resolves.toMatchObject({ behavior: 'allow' });
    baseQ1.push(sdk.result({ result: 'ok' }));
    await collectUntil(it1, isTurnCompleted);
    await s1.close('done');

    // Case 2: alive:false drain where initialize rejects -> finish() still withdraws unconfirmed request before turn.completed!
    const prompt2 = new AsyncQueue<SDKUserMessage>();
    const s2 = new ClaudeCodeSession({
      args,
      options: {},
      profile: defaultProfile('default'),
      sessionId: 'sess-unconfirmed-2',
      prompt: prompt2,
      stderrTail: () => '',
      adopt: {
        version: 1,
        holdId: 'hold-u2',
        sessionKey: 's:unconfirmed',
        nativeSessionId: 'sess-unconfirmed-2',
        turnId: 't-u2',
        inputIds: ['in-u2'],
        openRequestIds: ['req-exited'],
        lastSeq: 4,
        seenMessageUuids: [],
        seenToolUseIds: [],
        updatedAt: Date.now(),
      },
      hold: { holdId: 'hold-u2', stateDir: dir },
    });
    const baseQ2 = new FakeQuery(prompt2, {});
    const q2: QueryLike = Object.assign(baseQ2, {
      initializationResult: () => Promise.reject(new Error('Query closed')),
    });
    s2.attach(q2);
    baseQ2.push(sdk.result({ result: 'finished while down' }));
    const evs2 = await collectUntil(s2.events[Symbol.asyncIterator](), isTurnCompleted);
    const resolvedIdx = evs2.findIndex((e) => e.body.t === 'request.resolved' && e.body.requestId === 'req-exited');
    const completedIdx = evs2.findIndex((e) => e.body.t === 'turn.completed');
    expect(resolvedIdx).toBeGreaterThan(-1);
    expect(resolvedIdx).toBeLessThan(completedIdx);
    expect(evs2[resolvedIdx]!.body).toEqual({
      t: 'request.resolved',
      requestId: 'req-exited',
      decision: null,
      by: 'runtime_cancelled',
      reason: 'host_restarted',
    });
    await s2.close('done');
  });

  it('does not leak idle CLI workers inside aio-hold across graceful detach or SIGKILL restart #RS-3', async () => {
    const dir = makePrivDir('aio-hi-');
    const stateDir = makePrivDir('aio-his-');
    const sock = join(stateDir, 'hold.sock');
    const cli = makeFakeCliScript(dir);
    const daemon = new HoldDaemon({ socketPath: sock, exitGraceMs: 60_000 });
    await daemon.start();
    cleanups.push(() => daemon.stop({ killWorkers: true }));

    // 1. Graceful detach on an IDLE session must terminate the idle worker (zero alive workers left).
    const h1 = new ClaudeCodeHarness({
      claudePath: cli,
      hold: { enabled: true, spawn: 'daemon', socketPath: sock, stateDir },
    });
    const openArgs: HarnessOpenArgs = {
      sessionKey: 's:idle-leak',
      generation: 1,
      cwd: dir,
      run: { model: 'haiku', profile: 'default' },
    };
    const s1 = await h1.open(openArgs);
    const nativeId = s1.nativeId()!;
    const it1 = s1.events[Symbol.asyncIterator]();
    await s1.startTurn('t-idle-1', [input('in-idle-1', 'quick')]);
    await collectUntil(it1, isTurnCompleted);

    // Session is now idle (!turn && requests.size === 0).
    expect(daemon.listWorkers().filter((w) => w.alive)).toHaveLength(1);
    await h1.detach!();
    await waitFor('idle worker terminated on graceful detach', () => daemon.listWorkers().filter((w) => w.alive).length === 0);

    // 2. SIGKILL-while-idle simulation: an unattached idle worker stays in aio-hold, then a fresh spawn for the
    // same sessionId reaps the old unattached worker so orphan CLIs never accumulate!
    const cRaw = await HoldConnection.connect(sock);
    cleanups.push(() => cRaw.destroy());
    await cRaw.hello('raw');
    await cRaw.request({
      t: 'spawn',
      holdId: 'orphan-idle-1',
      sessionId: nativeId,
      command: process.execPath,
      args: ['-e', 'process.stdin.resume(); setInterval(() => {}, 1000);'],
    });
    // Simulate daemon SIGKILL by dropping the socket (worker becomes unattached & alive).
    cRaw.destroy();
    await waitFor('orphan worker alive in hold daemon', () => daemon.listWorkers().some((w) => w.holdId === 'orphan-idle-1' && w.alive));

    // Restarted harness opens the same sessionId -> HoldDaemon.onSpawn must reap 'orphan-idle-1'!
    const h2 = new ClaudeCodeHarness({
      claudePath: cli,
      hold: { enabled: true, spawn: 'daemon', socketPath: sock, stateDir },
    });
    const s2 = await h2.open({ ...openArgs, generation: 2, resume: nativeId });
    await waitFor('orphan worker reaped on fresh spawn for same sessionId', () => {
      const orphan = daemon.listWorkers().find((w) => w.holdId === 'orphan-idle-1');
      return orphan?.alive === false;
    });
    expect(daemon.listWorkers().filter((w) => w.alive)).toHaveLength(1);
    await s2.close('done');
  }, 20_000);

  it('adoptOnly fails fast without spawning a fresh CLI when aio-hold or snapshot is unavailable #RS-3', async () => {
    const dir = makePrivDir('aio-ha-');
    const stateDir = makePrivDir('aio-has-');
    const sock = join(stateDir, 'hold.sock');
    const spawnMarker = join(dir, 'spawn-count.txt');
    const cli = join(dir, 'fake-claude-count.mjs');
    const baseCli = readFileSync(makeFakeCliScript(dir), 'utf8');
    writeFileSync(
      cli,
      `${baseCli}\nimport { appendFileSync } from 'node:fs';\nif (!process.argv.includes('--version')) appendFileSync(${JSON.stringify(spawnMarker)}, 'spawn\\n');\n`,
      { mode: 0o755 },
    );
    const h = new ClaudeCodeHarness({
      claudePath: cli,
      hold: { enabled: true, spawn: 'own', socketPath: sock, stateDir },
    });
    cleanups.push(() => stopOwnHoldDaemon(stateDir));
    await h.probe();
    await expect(
      h.open({
        sessionKey: 's:adopt-only-miss',
        generation: 1,
        cwd: dir,
        resume: 'sess-missing',
        run: { model: 'haiku', profile: 'default' },
        options: { adoptOnly: true },
      }),
    ).rejects.toMatchObject({ code: 'adopt_unavailable' });
    expect(existsSync(spawnMarker)).toBe(false);
  });

  it('rejects startTurn/steer/interrupt/respond once detached and preserves HoldTurnSnapshot on adoptOnly barrier timeout #RS-3', async () => {
    const dir = makePrivDir('aio-hd3-');
    const stateDir = makePrivDir('aio-hds3-');
    const sock = join(stateDir, 'hold.sock');
    const cli = join(dir, 'fake-claude-slow-reinit.mjs');
    const userMarker = join(dir, 'user-seen');
    const baseCli = readFileSync(makeFakeCliScript(dir), 'utf8');
    // Write userMarker on first `user` message, keep turn running until killed, and delay reattach `initialize` response by 400ms.
    const patchedCli = baseCli
      .replace(
        "if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {",
        "if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {\n    if (initialized) { setTimeout(() => write({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { commands: [], output_style: 'default', available_output_styles: ['default'], models: [], account: {}, pending_permission_requests: [], pending_user_dialog_requests: [] } } }), 400); return; }",
      )
      .replace(
        "if (msg.type === 'user') {",
        `if (msg.type === 'user') {\n    writeFileSync(${JSON.stringify(userMarker)}, '1');`,
      )
      .replace('const delayMs = text.includes(\'HOLD_SLOW\') ? 400 : 10;', 'const delayMs = text.includes(\'HOLD_SLOW\') ? 5000 : 10;')
      .replace("import readline from 'node:readline';", "import { writeFileSync } from 'node:fs';\nimport readline from 'node:readline';");
    writeFileSync(cli, patchedCli, { mode: 0o755 });

    const h1 = new ClaudeCodeHarness({
      claudePath: cli,
      hold: { enabled: true, spawn: 'own', socketPath: sock, stateDir },
    });
    cleanups.push(() => stopOwnHoldDaemon(stateDir));
    const s1 = await h1.open({
      sessionKey: 's:det-fence',
      generation: 1,
      cwd: dir,
      run: { model: 'haiku', profile: 'default' },
    });
    const nativeId = s1.nativeId()!;
    await s1.startTurn('t-det-1', [input('in-1', 'HOLD_SLOW hi')]);
    await waitFor('fake-claude initialized and started turn', () => existsSync(userMarker));
    await h1.detach!();

    await expect(s1.startTurn('t-after', [input('in-2', 'x')])).rejects.toMatchObject({ code: 'detached' });
    await expect(s1.steer([input('in-3', 'x')], 't-det-1')).rejects.toMatchObject({ code: 'detached' });
    await expect(s1.interrupt('t-det-1')).rejects.toMatchObject({ code: 'detached' });
    await expect(s1.respond('req-x', { kind: 'allow_once' })).rejects.toMatchObject({ code: 'detached' });
    expect(loadHoldTurnSnapshot(stateDir, nativeId)).toBeDefined();

    const h2 = new ClaudeCodeHarness({
      claudePath: cli,
      hold: { enabled: true, spawn: 'daemon', socketPath: sock, stateDir },
    });
    await expect(
      h2.open({
        sessionKey: 's:det-fence',
        generation: 2,
        cwd: dir,
        resume: nativeId,
        run: { model: 'haiku', profile: 'default' },
        options: { adoptOnly: true, reattachTimeoutMs: 40 },
      }),
    ).rejects.toThrow(/reattach barrier timed out/);

    // HoldTurnSnapshot must NOT be wiped by the adoptOnly timeout!
    expect(loadHoldTurnSnapshot(stateDir, nativeId)).toBeDefined();
  }, 15_000);
});
