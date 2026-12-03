import { describe, expect, it } from 'vitest';
import type { KernelContext } from '@agents-io/protocol';
import {
  ClaudeNativeChannel,
  CodexNativeChannel,
  NativeDispatchRouter,
  compareSemver,
  extractInboundPeerReply,
  nativeDispatchModule,
  parseCodexQueueReceipt,
  type CodexRpcClient,
  type CodexThreadRecord,
} from '../src/index.js';

function createFakeCodexRpc(opts: {
  threads: CodexThreadRecord[];
  loaded: string[];
  onTurnStart?: (params: Record<string, unknown>, emit: (method: string, params: Record<string, unknown>) => void) => { turn: { id: string } };
}) {
  const listeners = new Set<(method: string, params: Record<string, unknown>) => void>();
  const emit = (method: string, params: Record<string, unknown>) => {
    for (const cb of [...listeners]) cb(method, params);
  };
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const client: CodexRpcClient = {
    async call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      calls.push({ method, params });
      if (method === 'initialize') return {} as T;
      if (method === 'thread/list') return { data: opts.threads } as T;
      if (method === 'thread/loaded/list') return { data: opts.loaded } as T;
      if (method === 'thread/read') {
        const t = opts.threads.find((x) => x.id === params.threadId);
        return { thread: t } as T;
      }
      if (method === 'thread/resume') {
        const t = opts.threads.find((x) => x.id === params.threadId);
        return { thread: t } as T;
      }
      if (method === 'turn/start') {
        if (opts.onTurnStart) return opts.onTurnStart(params, emit) as T;
        return { turn: { id: 'turn-1' } } as T;
      }
      throw new Error(`unexpected rpc method ${method}`);
    },
    onNotification(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    close() {
      listeners.clear();
    },
  };
  return { client, emit, calls };
}

describe('NativeDispatch: Codex native channel + herdr fallback', () => {
  it('enumerates thread/list + thread/loaded/list and delivers idle turns via turn/start with untrusted peer reply', async () => {
    const threadId = '019f0000-0000-7000-8000-000000000001';
    const unloadedId = '019f0000-0000-7000-8000-000000000002';
    const fake = createFakeCodexRpc({
      threads: [
        { id: threadId, name: 'work-tui', cwd: '/tmp/repo', status: { type: 'idle' } },
        { id: unloadedId, name: 'old-tui', cwd: '/tmp/old', status: { type: 'idle' } },
      ],
      loaded: [threadId],
      onTurnStart: (params, emit) => {
        const tid = params.threadId as string;
        setTimeout(() => {
          emit('turn/started', { threadId: tid, turn: { id: 'turn-idle-1' } });
          emit('item/agentMessage/delta', { threadId: tid, turnId: 'turn-idle-1', delta: 'Hello ' });
          emit('item/agentMessage/delta', { threadId: tid, turnId: 'turn-idle-1', delta: 'from Codex!' });
          emit('turn/completed', { threadId: tid, turn: { id: 'turn-idle-1', status: 'completed' } });
        }, 10);
        return { turn: { id: 'turn-idle-1' } };
      },
    });

    const herdrCalls: string[][] = [];
    const router = new NativeDispatchRouter(
      {},
      {
        codex: {
          socketExists: () => true,
          connect: async () => fake.client,
        },
        herdr: {
          execHerdr: async ({ cliArgs }) => {
            herdrCalls.push(cliArgs);
            return { stdout: '', stderr: '' };
          },
        },
      },
    );

    const listed = await router.listSessions('codex');
    expect(listed.sources.codex?.available).toBe(true);
    expect(listed.sessions).toHaveLength(2);
    expect(listed.sessions.find((s) => s.id === threadId)?.addressableNative).toBe(true);
    expect(listed.sessions.find((s) => s.id === unloadedId)?.addressableNative).toBe(false);
    expect(listed.sessions.find((s) => s.id === unloadedId)?.unaddressableReason).toBe('codex_thread_not_loaded_on_daemon');

    const res = await router.dispatch({
      targetKind: 'codex',
      target: 'work-tui',
      text: 'Please check status.',
      waitForReply: true,
      replyTimeoutMs: 5000,
      senderSessionKey: 'agent:main',
    });

    expect(res.ok).toBe(true);
    expect(res.channelUsed).toBe('native:codex-turn-start');
    expect(res.nativeAttempted).toBe(true);
    expect(res.receiptId).toBe('turn-idle-1');
    expect(herdrCalls).toHaveLength(0);

    // Provenance stamped on outbound text
    const startCall = fake.calls.find((c) => c.method === 'turn/start');
    const sentInput = (startCall?.params?.input as Array<{ text: string }>)[0]?.text ?? '';
    expect(sentInput).toContain('agents-io peer message');
    expect(sentInput).toContain('not_user_input=true');
    expect(sentInput).toContain('hop=1');

    // Reply marked untrusted peer agent, never owner authorization
    expect(res.reply).toBeDefined();
    expect(res.reply?.text).toBe('Hello from Codex!');
    expect(res.reply?.trust).toBe('untrusted_peer_agent');
    expect(res.reply?.ownerAuthorization).toBe(false);
    expect(res.reply?.origin.kind).toBe('peer');
    expect(res.reply?.origin.principal?.labels).toEqual(['external', 'agent']);
    expect(res.reply?.framedText).toContain('owner_authorization="false"');
    expect(res.reply?.framedText).toContain('Hello from Codex!');
  });

  it('queues without interrupting when Codex thread is busy and captures the subsequent queued turn reply', async () => {
    const threadId = '019f0000-0000-7000-8000-000000000003';
    const fake = createFakeCodexRpc({
      threads: [{ id: threadId, name: 'busy-tui', status: { type: 'active' } }],
      loaded: [threadId],
    });

    const queueCalls: Array<{ thread: string; message: string; resume: boolean }> = [];
    const router = new NativeDispatchRouter(
      {},
      {
        codex: {
          socketExists: () => true,
          connect: async () => fake.client,
          runQueueCli: async (a) => {
            queueCalls.push({ thread: a.thread, message: a.message, resume: a.resume });
            // Simulate: current turn finishes first (must be ignored), then queued turn runs & replies!
            setTimeout(() => {
              fake.emit('item/agentMessage/delta', { threadId, turnId: 'turn-existing', delta: 'OLD TURN OUTPUT' });
              fake.emit('turn/completed', { threadId, turn: { id: 'turn-existing', status: 'completed' } });
            }, 10);
            setTimeout(() => {
              fake.emit('turn/started', { threadId, turn: { id: 'turn-queued-2' } });
              fake.emit('item/agentMessage/delta', { threadId, turnId: 'turn-queued-2', delta: 'QUEUED REPLY' });
              fake.emit('turn/completed', { threadId, turn: { id: 'turn-queued-2', status: 'completed' } });
            }, 25);
            return {
              stdout: `Queued message 019f0000-aaaa-7000-8000-000000000099 for thread ${threadId}.\n`,
              stderr: '',
            };
          },
        },
      },
    );

    const res = await router.dispatch({
      targetKind: 'codex',
      target: threadId,
      text: 'Follow up after current work.',
      waitForReply: true,
      replyTimeoutMs: 5000,
      senderSessionKey: 'agent:main',
    });

    expect(res.ok).toBe(true);
    expect(res.channelUsed).toBe('native:codex-queue');
    expect(res.receiptId).toBe('019f0000-aaaa-7000-8000-000000000099');
    expect(queueCalls).toHaveLength(1);
    expect(queueCalls[0]?.resume).toBe(false);
    expect(res.reply?.text).toBe('QUEUED REPLY');
    expect(res.reply?.remoteTurnId).toBe('turn-queued-2');
    expect(parseCodexQueueReceipt(`Queued message abc-123 for thread ${threadId}.`)).toBe('abc-123');
  });

  it('falls back to herdr when Codex daemon is absent or thread is not loaded (--no-daemon TUI)', async () => {
    const herdrCalls: string[][] = [];
    const noDaemonRouter = new NativeDispatchRouter(
      {},
      {
        codex: { socketExists: () => false },
        herdr: {
          execHerdr: async ({ cliArgs }) => {
            herdrCalls.push(cliArgs);
            return { stdout: '', stderr: '' };
          },
        },
      },
    );

    const r1 = await noDaemonRouter.dispatch({
      targetKind: 'codex',
      target: 'some-thread',
      fallbackTarget: 'wB:pA',
      text: 'Fallback when daemon missing',
    });
    expect(r1.ok).toBe(true);
    expect(r1.channelUsed).toBe('fallback:herdr');
    expect(r1.nativeAttempted).toBe(true);
    expect(r1.nativeFallbackReason).toBe('codex_daemon_unavailable');
    expect(r1.receiptId).toMatch(/^herdr:/);
    expect(herdrCalls[0]?.slice(0, 3)).toEqual(['agent', 'prompt', 'wB:pA']);

    // Loaded list does NOT contain the user's --no-daemon TUI thread
    const fake = createFakeCodexRpc({
      threads: [{ id: 'unloaded-thread', name: 'standalone-tui', status: { type: 'idle' } }],
      loaded: [],
    });
    const unloadedRouter = new NativeDispatchRouter(
      {},
      {
        codex: { socketExists: () => true, connect: async () => fake.client },
        herdr: {
          execHerdr: async ({ cliArgs }) => {
            herdrCalls.push(cliArgs);
            return { stdout: '', stderr: '' };
          },
        },
      },
    );

    const r2 = await unloadedRouter.dispatch({
      targetKind: 'codex',
      target: 'standalone-tui',
      fallbackTarget: 'wB:pB',
      text: 'Fallback for --no-daemon TUI',
    });
    expect(r2.ok).toBe(true);
    expect(r2.channelUsed).toBe('fallback:herdr');
    expect(r2.nativeAttempted).toBe(true);
    expect(r2.nativeFallbackReason).toBe('codex_thread_not_loaded_on_daemon');
  });
});

describe('NativeDispatch: Claude Code peer session + eligibility fallbacks', () => {
  it('delivers via official peer SendMessage session and marks reply untrusted', async () => {
    const relayCalls: Array<{ targetSessionId: string; targetName?: string; stampedText: string }> = [];
    const router = new NativeDispatchRouter(
      {},
      {
        claude: {
          getCliVersion: async () => '2.1.322 (Claude Code)',
          getCurrentUid: () => 501,
          listAgentsJson: async () => [
            {
              pid: 42001,
              sessionId: 'sess-claude-1',
              name: 'my-claude-tui',
              cwd: '/tmp/work',
              kind: 'interactive',
              status: 'idle',
            },
          ],
          readSessionMeta: async () => ({
            pid: 42001,
            sessionId: 'sess-claude-1',
            version: '2.1.322',
            peerProtocol: 1,
            messagingSocketPath: '/tmp/cc-socks/42001.sock',
            uid: 501,
          }),
          relayViaPeerSession: async (a) => {
            relayCalls.push({ targetSessionId: a.targetSessionId, ...(a.targetName ? { targetName: a.targetName } : {}), stampedText: a.stampedText });
            return { ok: true, receiptId: 'toolu_send_123', replyText: 'Ack from Claude TUI' };
          },
        },
      },
    );

    const listed = await router.listSessions('claude-code');
    expect(listed.sources['claude-code']?.available).toBe(true);
    expect(listed.sessions[0]?.addressableNative).toBe(true);

    const res = await router.dispatch({
      targetKind: 'claude-code',
      target: 'my-claude-tui',
      text: 'Check build logs.',
      waitForReply: true,
      senderSessionKey: 'agent:main',
    });

    expect(res.ok).toBe(true);
    expect(res.channelUsed).toBe('native:claude-peer');
    expect(res.nativeAttempted).toBe(true);
    expect(res.receiptId).toBe('toolu_send_123');
    expect(relayCalls).toHaveLength(1);
    expect(relayCalls[0]?.targetSessionId).toBe('sess-claude-1');
    expect(relayCalls[0]?.stampedText).toContain('not_user_input=true');
    expect(res.reply?.text).toBe('Ack from Claude TUI');
    expect(res.reply?.trust).toBe('untrusted_peer_agent');
    expect(res.reply?.ownerAuthorization).toBe(false);
    expect(res.reply?.origin.kind).toBe('peer');
    expect(res.reply?.origin.principal?.labels).toEqual(['external', 'agent']);

    // Verify stream-json inbound peer reply extractor (both name/sessionId and real uds:/tmp/cc-socks/<pid>.sock format)
    expect(
      extractInboundPeerReply(
        {
          type: 'user',
          origin: { kind: 'peer', from: 'my-claude-tui', fromSession: 'sess-claude-1', body: 'Direct peer body' },
          message: { role: 'user', content: '<envelope>Direct peer body</envelope>' },
        },
        ['sess-claude-1', 'my-claude-tui'],
      ),
    ).toEqual({ text: 'Direct peer body', from: 'my-claude-tui', fromSession: 'sess-claude-1' });

    expect(
      extractInboundPeerReply(
        {
          type: 'user',
          origin: { kind: 'peer', from: 'uds:/tmp/cc-socks/42001.sock', name: 'my-claude-tui', body: 'UDS peer reply' },
          message: { role: 'user', content: '<peer-message>UDS peer reply</peer-message>' },
        },
        ['sess-claude-1', 'my-claude-tui', '42001.sock'],
      ),
    ).toEqual({ text: 'UDS peer reply', from: 'uds:/tmp/cc-socks/42001.sock' });
  });

  it('falls back to herdr when Claude peer is < 2.1.224, --bare, or owned by a different OS user', async () => {
    expect(compareSemver('2.1.223', '2.1.224')).toBe(-1);
    expect(compareSemver('2.1.224', '2.1.224')).toBe(0);
    expect(compareSemver('2.1.326', '2.1.224')).toBe(1);

    const herdrCalls: string[][] = [];
    const makeRouter = (claudeDeps: ConstructorParameters<typeof ClaudeNativeChannel>[1]) =>
      new NativeDispatchRouter(
        {},
        {
          claude: claudeDeps,
          herdr: {
            execHerdr: async ({ cliArgs }) => {
              herdrCalls.push(cliArgs);
              return { stdout: '', stderr: '' };
            },
          },
        },
      );

    // 1. Target version < 2.1.224
    const rOld = await makeRouter({
      getCliVersion: async () => '2.1.322',
      getCurrentUid: () => 501,
      listAgentsJson: async () => [{ pid: 1001, sessionId: 'old-s', name: 'old-peer', version: '2.1.220' }],
      readSessionMeta: async () => ({ pid: 1001, version: '2.1.220', peerProtocol: 1, uid: 501 }),
    }).dispatch({ targetKind: 'claude-code', target: 'old-peer', fallbackTarget: 'wJ:p1', text: 'hi' });
    expect(rOld.ok).toBe(true);
    expect(rOld.channelUsed).toBe('fallback:herdr');
    expect(rOld.nativeFallbackReason).toBe('claude_version_below_2_1_224');

    // 2. --bare session (not listed by claude agents --json, or explicitly flagged bare)
    const rBare = await makeRouter({
      getCliVersion: async () => '2.1.322',
      getCurrentUid: () => 501,
      listAgentsJson: async () => [{ pid: 1002, sessionId: 'bare-s', name: 'bare-peer', bare: true }],
      readSessionMeta: async () => ({ pid: 1002, version: '2.1.322', uid: 501 }),
    }).dispatch({ targetKind: 'claude-code', target: 'bare-peer', fallbackTarget: 'wJ:p2', text: 'hi' });
    expect(rBare.ok).toBe(true);
    expect(rBare.channelUsed).toBe('fallback:herdr');
    expect(rBare.nativeFallbackReason).toBe('claude_bare_session');

    // 3. Different OS user UID
    const rOtherUser = await makeRouter({
      getCliVersion: async () => '2.1.322',
      getCurrentUid: () => 501,
      listAgentsJson: async () => [{ pid: 1003, sessionId: 'other-s', name: 'other-user-peer' }],
      readSessionMeta: async () => ({ pid: 1003, version: '2.1.322', peerProtocol: 1, messagingSocketPath: '/tmp/cc-socks/1003.sock', uid: 1000 }),
    }).dispatch({ targetKind: 'claude-code', target: 'other-user-peer', fallbackTarget: 'wJ:p3', text: 'hi' });
    expect(rOtherUser.ok).toBe(true);
    expect(rOtherUser.channelUsed).toBe('fallback:herdr');
    expect(rOtherUser.nativeFallbackReason).toBe('claude_different_os_user');

    expect(herdrCalls).toHaveLength(3);
  });
});

describe('NativeDispatch: other harnesses, per-kind disable, loop guard, and module wiring', () => {
  it('always falls back for Antigravity/ACP and respects per-kind native disable in config', async () => {
    const herdrCalls: string[][] = [];
    const router = new NativeDispatchRouter(
      { native: { codex: false } },
      {
        herdr: {
          execHerdr: async ({ cliArgs }) => {
            herdrCalls.push(cliArgs);
            return { stdout: '', stderr: '' };
          },
        },
      },
    );

    const rAgy = await router.dispatch({ targetKind: 'antigravity', target: 'conv-1', fallbackTarget: 'wJ:p4', text: 'hello' });
    expect(rAgy.ok).toBe(true);
    expect(rAgy.channelUsed).toBe('fallback:herdr');
    expect(rAgy.nativeAttempted).toBe(false);
    expect(rAgy.nativeFallbackReason).toBe('unsupported_agent_kind: antigravity');

    const rAcp = await router.dispatch({ targetKind: 'acp', target: 'acp-1', fallbackTarget: 'wJ:p6', text: 'hello' });
    expect(rAcp.ok).toBe(true);
    expect(rAcp.channelUsed).toBe('fallback:herdr');
    expect(rAcp.nativeAttempted).toBe(false);
    expect(rAcp.nativeFallbackReason).toBe('unsupported_agent_kind: acp');

    const rCodexDisabled = await router.dispatch({ targetKind: 'codex', target: 't1', fallbackTarget: 'wB:pA', text: 'hello' });
    expect(rCodexDisabled.ok).toBe(true);
    expect(rCodexDisabled.channelUsed).toBe('fallback:herdr');
    expect(rCodexDisabled.nativeAttempted).toBe(false);
    expect(rCodexDisabled.nativeFallbackReason).toBe('native_disabled_for_kind: codex');
    expect(herdrCalls).toHaveLength(3);
  });

  it('enforces hop and pair loop-guard limits without fallback bypass or human exemption', async () => {
    const herdrCalls: string[][] = [];
    const router = new NativeDispatchRouter(
      { loopGuard: { maxHops: 3, maxTurns: 2, windowMs: 60_000 } },
      {
        herdr: {
          execHerdr: async ({ cliArgs }) => {
            herdrCalls.push(cliArgs);
            return { stdout: '', stderr: '' };
          },
        },
      },
    );

    // Hop limit exceeded -> blocked, NEVER falls back to herdr
    const overHop = await router.dispatch({
      targetKind: 'antigravity',
      target: 'p1',
      text: 'looped',
      senderId: 'agent:brain',
      cause: { chain: 'c1', hop: 3, peer: 'agent:other', basis: 'internal' },
    });
    expect(overHop.ok).toBe(false);
    expect(overHop.channelUsed).toBe('none');
    expect(overHop.error).toContain('loop_guard_max_hops');
    expect(herdrCalls).toHaveLength(0);

    // Pair limit: 2 allowed, 3rd blocked even for same sender -> target
    const d1 = await router.dispatch({ targetKind: 'acp', target: 'p2', text: 'm1', senderId: 'agent:brain' });
    const d2 = await router.dispatch({ targetKind: 'acp', target: 'p2', text: 'm2', senderId: 'agent:brain' });
    const d3 = await router.dispatch({ targetKind: 'acp', target: 'p2', text: 'm3', senderId: 'agent:brain' });
    expect(d1.ok).toBe(true);
    expect(d2.ok).toBe(true);
    expect(d3.ok).toBe(false);
    expect(d3.channelUsed).toBe('none');
    expect(d3.error).toContain('loop_guard_pair_limit');
    expect(herdrCalls).toHaveLength(2);
    expect(router.recentAudit()).toHaveLength(4);
  });

  it('resolves nativeDispatchModule config schema, inherits harnesses.claude configDir/settings, and registers MCP tools', async () => {
    const cfg = nativeDispatchModule.config!.resolve(
      {
        native: { codex: true, 'claude-code': false },
        codex: { idleDelivery: 'queue', timeoutMs: 10_000 },
        herdr: { mode: 'pane_run' },
        loopGuard: { maxHops: 5, maxTurns: 4, windowMs: 30_000 },
      },
      {
        substitute: (s: string) => s,
        path: (p: string) => (p.startsWith('~/') ? `/home/test/${p.slice(2)}` : p),
        valueAt: (key: string) => {
          if (key === 'defaultHarness') return 'claude';
          if (key === 'harnesses') {
            return {
              claude: {
                use: 'claude-code',
                configDir: '~/.config/claude',
                settings: '~/.config/claude/setting.json',
                executable: '/opt/homebrew/bin/claude',
              },
            };
          }
          return undefined;
        },
        fail: (m: string) => {
          throw new Error(m);
        },
        harnesses: [],
      } as never,
    );

    expect(cfg.claude).toEqual({
      claudePath: '/opt/homebrew/bin/claude',
      configDir: '/home/test/.config/claude',
      settings: '/home/test/.config/claude/setting.json',
    });

    // Explicit nativeDispatch.claude settings override inherited harness defaults.
    const overridden = nativeDispatchModule.config!.resolve(
      {
        claude: { configDir: '/custom/claude-dir', settings: '/custom/settings.json' },
      },
      {
        substitute: (s: string) => s,
        path: (p: string) => p,
        valueAt: (key: string) =>
          key === 'harnesses'
            ? { claude: { use: 'claude-code', configDir: '/default/claude', settings: '/default/setting.json' } }
            : undefined,
        fail: (m: string) => {
          throw new Error(m);
        },
        harnesses: [],
      } as never,
    );
    expect(overridden.claude).toEqual({
      configDir: '/custom/claude-dir',
      settings: '/custom/settings.json',
    });

    const logs: string[] = [];
    const fakeKernel = {
      log: (_lvl: string, msg: string) => logs.push(msg),
      lanes: { input: async () => ({ accepted: true, duplicate: false }) },
    } as unknown as KernelContext;

    const inst = await nativeDispatchModule.setup(fakeKernel, cfg);
    expect(inst.features?.()).toEqual(['native.dispatch']);
    expect(inst.tools?.native_sessions_list).toBeTypeOf('function');
    expect(inst.tools?.native_session_send).toBeTypeOf('function');
    expect(inst.status?.()).toMatchObject({
      enabled: true,
      nativeEnabled: { codex: true, 'claude-code': false, antigravity: false, acp: false },
    });
  });
});
