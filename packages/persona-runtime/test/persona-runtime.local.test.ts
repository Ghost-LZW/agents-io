import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ClientCommand, Decision, InputRecord, KernelContext, KernelSubscription, Origin, SessionEvent } from '@agents-io/protocol';
import { LoopGuard } from '@agents-io/session';
import { tmpDir } from '@agents-io/testkit';
import {
  Peer,
  PERSONA_RUNTIME_PRINCIPAL_ID,
  RpcError,
  clampInboxMode,
  createAgentsIoPersonaRuntime,
  defaultSocketPath,
  inboxDenyDisallowedTools,
  isInsideDir,
  matchShellGateTool,
  matchesDenyReadPaths,
  pageItems,
  personaRuntimeModule,
  type AgentsIoRuntimeBackend,
  type HubTool,
  type InteractionPayload,
  type InteractionResolution,
} from '../src/index.js';

interface FakeNode {
  socketPath: string;
  hello: Record<string, unknown> | undefined;
  peer: Peer | undefined;
  ready: Promise<void>;
  events: Array<{ event: string; params: Record<string, unknown> }>;
  asked: InteractionPayload[];
  attestCalls: Array<Record<string, unknown>>;
  mcpToolsCalls: Array<Record<string, unknown>>;
  mcpCalls: Array<Record<string, unknown>>;
  tools: HubTool[];
  issueOriginToken: (token: string, opts?: { sessionId?: string; fresh?: boolean }) => void;
  resolveInteraction: (ix: InteractionPayload) => InteractionResolution | Promise<InteractionResolution>;
  last(event: string): Record<string, unknown> | undefined;
  all(event: string): Array<Record<string, unknown>>;
  setHub(connected: boolean): void;
  close(): Promise<void>;
}

async function startFakeNode(opts: { features?: string[]; tools?: HubTool[]; hub?: boolean } = {}): Promise<FakeNode> {
  const dir = tmpDir('aio-prt-');
  const socketPath = join(dir, 'runtime.sock');
  let markReady!: () => void;
  const ready = new Promise<void>((r) => {
    markReady = r;
  });

  const issuedTokens = new Map<string, { sessionId?: string; fresh?: boolean }>();
  const knownSessions = new Set<string>();
  const attestedPids = new Map<number, string>();

  const node: FakeNode = {
    socketPath,
    hello: undefined,
    peer: undefined,
    ready,
    events: [],
    asked: [],
    attestCalls: [],
    mcpToolsCalls: [],
    mcpCalls: [],
    tools: opts.tools ?? [
      { name: 'ask_user', description: 'Ask user' },
      { name: 'phone_notify', description: 'Notify phone' },
    ],
    issueOriginToken: (token, o = {}) => {
      issuedTokens.set(token, o);
    },
    resolveInteraction: () => ({ allow: true }),
    last: (ev) => node.events.filter((e) => e.event === ev).at(-1)?.params,
    all: (ev) => node.events.filter((e) => e.event === ev).map((e) => e.params),
    setHub: (connected) => {
      hub = connected;
      node.peer?.notify('runtime.hub', { connected });
    },
    close: async () => {
      node.peer?.close();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    },
  };

  let hub = opts.hub ?? true;
  const features = opts.features ?? ['assistant_pids', 'prefer_running', 'session_live'];

  const server = createServer((socket) => {
    const p = new Peer(socket, {
      prefix: 'n',
      onRequest: async (method, params) => {
        if (method === 'runtime.hello') {
          node.hello = params;
          node.peer = p;
          setImmediate(markReady);
          return { protocol: 1, node_version: 'fake-1', hub, features };
        }
        if (method === 'mcp.tools') {
          node.mcpToolsCalls.push(params);
          return { tools: node.tools };
        }
        if (method === 'mcp.call') {
          node.mcpCalls.push(params);
          return { content: [{ type: 'text', text: `ran:${String(params.name)}` }], is_error: false };
        }
        if (method === 'interaction.create') {
          const ix = params.interaction as InteractionPayload;
          node.asked.push(ix);
          return node.resolveInteraction(ix);
        }
        if (method === 'session.attest_origin') {
          const sid = String(params.session_id ?? '');
          const origin = String(params.origin ?? '');
          const token = String(params.origin_token ?? '');
          const workerPid = Number(params.worker_pid ?? 0);
          if (origin !== 'inbox' || !sid || !Number.isSafeInteger(workerPid) || workerPid <= 0 || workerPid === process.pid) {
            throw new RpcError('invalid origin attestation parameters', 'invalid_origin');
          }
          const spec = issuedTokens.get(token);
          if (!spec) {
            throw new RpcError('unknown or already-used origin_token', 'invalid_origin');
          }
          if (spec.sessionId && spec.sessionId !== sid) {
            throw new RpcError('origin_token bound to different session_id', 'invalid_origin');
          }
          if (spec.fresh && knownSessions.has(sid)) {
            throw new RpcError('session is not fresh for start attestation', 'invalid_origin');
          }
          const ownerOfPid = attestedPids.get(workerPid);
          if (ownerOfPid && ownerOfPid !== sid) {
            throw new RpcError('worker_pid already attested to another session', 'invalid_origin');
          }
          issuedTokens.delete(token);
          knownSessions.add(sid);
          attestedPids.set(workerPid, sid);
          node.attestCalls.push(params);
          return { ok: true };
        }
        throw new Error(`unexpected method ${method}`);
      },
      onEvent: (event, params) => {
        node.events.push({ event, params });
      },
    });
  });

  await new Promise<void>((r) => server.listen(socketPath, r));
  return node;
}

async function until<T>(fn: () => T | undefined | false, timeoutMs = 3000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 15));
  }
}

interface RealisticFakeKernelOptions {
  records?: Map<string, string>;
  eventLogs?: Map<string, SessionEvent[]>;
  agentTools?: (agent: string | undefined) => string[];
  busySessions?: Set<string>;
}

function createRealisticFakeKernel(opts: RealisticFakeKernelOptions = {}) {
  const records = opts.records ?? new Map<string, string>();
  const eventLogs = opts.eventLogs ?? new Map<string, SessionEvent[]>();
  const busySessions = opts.busySessions ?? new Set<string>();
  const knownInputIds = new Map<string, Set<string | undefined>>();
  const openedLanes: Array<{
    sessionKey: string;
    agent?: string;
    opts?: {
      cwd?: string;
      env?: Record<string, string>;
      disallowedTools?: readonly string[];
      loopGuardExemptPrincipals?: readonly string[];
      eager?: boolean;
      reset?: boolean;
    };
  }> = [];
  const lanePids = new Map<string, number>();
  const laneEnvs = new Map<string, string>();
  let nextPid = 500_000;
  const commands: Array<{ cmd: ClientCommand; origin: Origin }> = [];
  const blobs: Array<{ mime: string; size: number }> = [];
  const runConfigs: Array<{ sessionKey: string; o: unknown }> = [];
  let runConfigRefusal: ((o: unknown) => string | undefined) | undefined;
  const instructionsMap = new Map<string, string | null>();
  const subscribers = new Map<string, { push: (ev: SessionEvent) => void; closed: boolean }>();
  const logs: Array<{ level: string; msg: string }> = [];
  const inputRecords: Array<{ sessionKey: string; input: InputRecord }> = [];
  let nextInputOverride: { ok: true; disposition?: 'new_turn' | 'queued' | 'observe_only' } | { ok: false; reason: string } | undefined;

  // Rebuild known inputIds from persisted log on startup (mirrors Lane.rebuildContext).
  for (const [sk, evs] of eventLogs) {
    const set = new Set<string | undefined>();
    for (const ev of evs) {
      if (ev.body.t === 'input.admitted') set.add(ev.body.inputId);
    }
    if (set.size > 0) knownInputIds.set(sk, set);
  }

  const kernel = {
    id: 'persona-runtime',
    log: (level: string, msg: string) => {
      logs.push({ level, msg });
    },
    events: (sk: string) => [...(eventLogs.get(sk) ?? [])],
    head: (sk: string) => eventLogs.get(sk)?.length ?? 0,
    subscribe: (sessionKey: string): KernelSubscription => {
      const queue: SessionEvent[] = [];
      let wake: (() => void) | undefined;
      const ctrl = {
        closed: false,
        push(ev: SessionEvent) {
          const log = eventLogs.get(sessionKey) ?? [];
          log.push(ev);
          eventLogs.set(sessionKey, log);
          if (ev.body.t === 'turn.started') busySessions.add(sessionKey);
          if (ev.body.t === 'turn.completed') busySessions.delete(sessionKey);
          queue.push(ev);
          const w = wake;
          wake = undefined;
          w?.();
        },
      };
      subscribers.set(sessionKey, ctrl);
      return {
        dropped: 0,
        close() {
          ctrl.closed = true;
          const w = wake;
          wake = undefined;
          w?.();
        },
        async *[Symbol.asyncIterator]() {
          while (!ctrl.closed || queue.length > 0) {
            if (queue.length > 0) {
              yield queue.shift()!;
              continue;
            }
            await new Promise<void>((r) => {
              wake = r;
            });
          }
        },
      };
    },
    agents: {
      names: () => ['brain'],
      tools: (agent: string | undefined) =>
        opts.agentTools ? opts.agentTools(agent) : ['persona_assistant_tools', 'persona_assistant_call'],
    },
    lanes: {
      has: (sk: string) => openedLanes.some((l) => l.sessionKey === sk),
      open: async (
        sessionKey: string,
        agent?: string,
        openOpts?: {
          cwd?: string;
          env?: Record<string, string>;
          disallowedTools?: readonly string[];
          loopGuardExemptPrincipals?: readonly string[];
          eager?: boolean;
          reset?: boolean;
        },
      ) => {
        openedLanes.push({ sessionKey, agent, opts: openOpts });
        if (openOpts?.reset) lanePids.delete(sessionKey);
        if (openOpts?.env) {
          const prevEnv = laneEnvs.get(sessionKey);
          const nextEnv = JSON.stringify(Object.keys(openOpts.env).sort().map((k) => [k, openOpts.env![k]]));
          if (prevEnv !== undefined && prevEnv !== nextEnv && !busySessions.has(sessionKey)) {
            lanePids.delete(sessionKey);
          }
          laneEnvs.set(sessionKey, nextEnv);
        }
        if (openOpts?.eager && !lanePids.has(sessionKey)) {
          lanePids.set(sessionKey, ++nextPid);
        }
        const pid = lanePids.get(sessionKey);
        return pid ? { workerPid: pid } : {};
      },
      workerPid: (sk: string) => lanePids.get(sk),
      close: async (sk: string) => {
        lanePids.delete(sk);
        busySessions.delete(sk);
      },
      setInstructions: async (sk: string, instr: string | null) => {
        const prev = instructionsMap.get(sk) ?? null;
        if (prev === instr) return;
        if (busySessions.has(sk)) {
          throw Object.assign(new Error(`session ${sk} is busy`), { code: 'busy' });
        }
        instructionsMap.set(sk, instr);
        lanePids.delete(sk);
      },
      command: async (cmd: ClientCommand, origin: Origin) => {
        commands.push({ cmd, origin });
        if (cmd.type === 'interrupt') {
          setTimeout(() => {
            subscribers.get(cmd.sessionKey)?.push({
              v: 1,
              sessionKey: cmd.sessionKey,
              generation: 1,
              seq: (eventLogs.get(cmd.sessionKey)?.length ?? 0) + 1,
              ts: Date.now(),
              body: { t: 'turn.completed', turnId: 't-int', status: 'interrupted' },
            } as SessionEvent);
          }, 15);
          return { ok: true as const, value: {} };
        }
        return { ok: true as const, value: {} };
      },
      input: async (sk: string, input: InputRecord) => {
        inputRecords.push({ sessionKey: sk, input });
        if (nextInputOverride) {
          const r = nextInputOverride;
          if (r.ok && r.disposition === 'observe_only') {
            const log = eventLogs.get(sk) ?? [];
            log.push({
              v: 1,
              sessionKey: sk,
              generation: 1,
              seq: log.length + 1,
              ts: Date.now(),
              body: { t: 'input.admitted', inputId: input.inputId, disposition: 'observe_only', input },
            } as unknown as SessionEvent);
            eventLogs.set(sk, log);
          }
          return r;
        }
        // Mirror real Lane.input dedupe by inputId (including undefined!).
        let known = knownInputIds.get(sk);
        if (!known) {
          known = new Set();
          knownInputIds.set(sk, known);
        }
        if (known.has(input.inputId)) {
          return { ok: true as const, disposition: 'duplicate' as const };
        }
        known.add(input.inputId);
        const disposition = busySessions.has(sk) ? ('queued' as const) : ('new_turn' as const);
        busySessions.add(sk);
        if (!lanePids.has(sk)) lanePids.set(sk, ++nextPid);
        const log = eventLogs.get(sk) ?? [];
        log.push({
          v: 1,
          sessionKey: sk,
          generation: 1,
          seq: log.length + 1,
          ts: Date.now(),
          body: { t: 'input.admitted', inputId: input.inputId, disposition, input },
        } as unknown as SessionEvent);
        eventLogs.set(sk, log);
        return { ok: true as const, disposition };
      },
    },
    records: {
      get: (k: string) => records.get(k),
      set: (k: string, v: string | undefined) => {
        if (v === undefined) records.delete(k);
        else records.set(k, v);
      },
    },
    blobs: {
      put: async (bytes: Uint8Array, meta: { mime: string }) => {
        blobs.push({ mime: meta.mime, size: bytes.byteLength });
        return `sha256:img-${blobs.length}`;
      },
    },
    runConfig: {
      get: () => ({ harness: 'h', kind: 'k', plan: true, ownerProfileSwitch: true, overridden: false }),
      set: (sessionKey: string, o: unknown) => {
        const code = runConfigRefusal?.(o);
        if (code) throw Object.assign(new Error(`refused: ${code}`), { code });
        runConfigs.push({ sessionKey, o });
      },
      presets: () => [],
      offering: () => [],
    },
  } as unknown as KernelContext;

  return {
    kernel,
    records,
    eventLogs,
    busySessions,
    openedLanes,
    lanePids,
    commands,
    blobs,
    runConfigs,
    instructionsMap,
    subscribers,
    logs,
    inputRecords,
    setNextInputOverride: (r: typeof nextInputOverride) => {
      nextInputOverride = r;
    },
    setRunConfigRefusal: (f: typeof runConfigRefusal) => {
      runConfigRefusal = f;
    },
  };
}

describe('PersonaRuntime with caps.assistant', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it('declares caps.assistant, filters stream/non-final snapshots/Codex messages, formats Bash/file cards, respects allowAlways, and handles mcp.tools', async () => {
    const node = await startFakeNode();
    cleanups.push(() => node.close());

    const sentInputs: Array<{
      sessionId: string;
      sessionKey: string;
      text: string;
      context?: string;
      clientMsgId?: string;
      assistant: boolean;
      mode?: string;
      assistantTools?: readonly HubTool[];
      callAssistantTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
    }> = [];
    const resolvedDecisions: Array<{ sessionKey: string; requestId: string; decision: Decision }> = [];
    const interrupted: string[] = [];

    const backend: AgentsIoRuntimeBackend = {
      async openSession({ assistant }) {
        return { workerPid: assistant ? 424242 : undefined, model: 'test-model' };
      },
      async sendInput(args) {
        sentInputs.push(args);
        return { queued: false };
      },
      async interrupt(sessionKey) {
        interrupted.push(sessionKey);
        return { settled: true };
      },
      async resolveRequest(sessionKey, requestId, decision) {
        resolvedDecisions.push({ sessionKey, requestId, decision });
      },
    };

    const { runtime, driver } = createAgentsIoPersonaRuntime(backend, {
      socketPath: node.socketPath,
      pushDelayMs: 5,
    });
    cleanups.push(() => runtime.stop());
    runtime.start();

    await node.ready;

    // 1. Handshake declares caps.assistant and fetches mcp.tools { assistant: true }.
    expect(node.hello).toMatchObject({
      runtime: 'agents-io',
      launcher: 'agents-io',
      caps: {
        start: true,
        send: true,
        interrupt: true,
        rename: true,
        close: true,
        assistant: true,
      },
    });
    await until(() => node.mcpToolsCalls.some((c) => c.assistant === true));

    // 2. session.start with assistant: true honors requested session_id, preserves cwd, and reports assistantPid.
    const started = await node.peer!.call<{ session: { session_id: string; cwd: string } }>('session.start', {
      session_id: 'asst-1',
      cwd: '/Users/demo/.persona/assistant',
      assistant: true,
    });
    expect(started.session.session_id).toBe('asst-1');
    expect(started.session.cwd).toBe('/Users/demo/.persona/assistant');

    const pidEvent = await until(() => node.last('runtime.assistant_pids'));
    expect(pidEvent).toEqual({ pids: { 'asst-1': 424242 } });

    // Refuses reporting main process PID.
    expect(runtime.assistantPid('asst-1', process.pid)).toBe(false);

    // 3. Watch the session (with since_seq: 0 and stale history -> must NOT emit an empty from_seq: 0 batch!).
    await node.peer!.call('session.watch', { session_id: 'asst-1', since_seq: 0, history: 'old-stale-history' });
    expect(node.all('session.items').some((p) => p.from_seq === 0 && (p.items as unknown[]).length === 0)).toBe(false);

    await node.peer!.call('session.send', {
      session_id: 'asst-1',
      text: 'Check the build',
      context: 'Live snapshot: 2 pending tasks',
      client_msg_id: 'cmsg-1',
      assistant: true,
      mode: 'default',
      memory_dir: '/Users/demo/.persona/memory',
    });

    // Duplicate send with same client_msg_id is deduplicated (does not invoke backend twice).
    await node.peer!.call('session.send', {
      session_id: 'asst-1',
      text: 'Check the build',
      client_msg_id: 'cmsg-1',
      assistant: true,
    });
    expect(sentInputs).toHaveLength(1);
    expect(sentInputs[0]).toMatchObject({
      sessionId: 'asst-1',
      text: 'Check the build',
      context: 'Live snapshot: 2 pending tasks',
      clientMsgId: 'cmsg-1',
      assistant: true,
      mode: 'default',
    });
    expect(sentInputs[0]!.assistantTools?.map((t) => t.name)).toEqual(['ask_user', 'phone_notify']);

    // Passthrough mcp.call { ..., assistant: true } works for assistant session.
    const toolRes = await sentInputs[0]!.callAssistantTool!('phone_notify', { text: 'hi' });
    expect(toolRes).toMatchObject({ is_error: false });
    expect(node.mcpCalls).toEqual([
      { name: 'phone_notify', args: { text: 'hi' }, session_id: 'asst-1', assistant: true },
    ]);

    // 4. Streaming deltas filter out reasoning / command_output / subagent deltas; non-final snapshots and Codex agent_message items are skipped.
    const sk = driver.getSession('asst-1')!.sessionKey;
    const mkEv = (seq: number, body: SessionEvent['body'], extra: Partial<SessionEvent> = {}): SessionEvent =>
      ({
        v: 1,
        sessionKey: sk,
        generation: 1,
        seq,
        ts: Date.now(),
        body,
        ...extra,
      }) as SessionEvent;

    driver.handleSessionEvent(sk, mkEv(1, { t: 'turn.started', turnId: 't1', inputIds: ['in1'], replyRoute: null }));
    // Reasoning, command_output, and subagent answer deltas MUST NOT leak to session.delta!
    driver.handleSessionEvent(sk, mkEv(2, { t: 'text.delta', delta: 'secret thinking ', stream: 'reasoning' }));
    driver.handleSessionEvent(sk, mkEv(3, { t: 'text.delta', delta: 'stdout noise ', stream: 'command_output' }));
    driver.handleSessionEvent(sk, mkEv(4, { t: 'text.delta', delta: 'subagent text ', stream: 'answer' }, { parentItemId: 'sub-1' }));
    driver.handleSessionEvent(sk, mkEv(5, { t: 'text.delta', delta: 'Working on ', stream: 'answer' }));
    // Codex agent_message / user_message item lifecycle must NOT become tool_use/tool_result!
    driver.handleSessionEvent(sk, mkEv(6, { t: 'item.started', item: { itemId: 'am1', type: 'agent_message', title: 'msg', status: 'running' } }));
    driver.handleSessionEvent(sk, mkEv(7, { t: 'item.completed', item: { itemId: 'am1', type: 'agent_message', title: 'msg', status: 'completed' } }));
    // Real command item with ItemSummary.result { preview, truncated, isError }.
    driver.handleSessionEvent(sk, mkEv(8, { t: 'item.started', item: { itemId: 'cmd1', type: 'command', title: 'pnpm test', status: 'running', inputSummary: 'pnpm test' } }));
    driver.handleSessionEvent(sk, mkEv(9, { t: 'item.completed', item: { itemId: 'cmd1', type: 'command', title: 'pnpm test', status: 'completed', result: { preview: 'all green', truncated: false, isError: false } } }));
    // Non-final snapshot followed by final:true snapshot -> ONLY ONE assistant reply item!
    driver.handleSessionEvent(sk, mkEv(10, { t: 'text.snapshot', text: 'Build is green.', final: false }));
    driver.handleSessionEvent(sk, mkEv(11, { t: 'text.snapshot', text: 'Build is green.', final: true }));
    driver.handleSessionEvent(sk, mkEv(12, { t: 'turn.completed', turnId: 't1', status: 'completed' }));

    await until(() => node.all('session.delta').some((d) => d.text === ''));
    const deltas = node.all('session.delta').map((d) => String(d.text));
    expect(deltas).toContain('Working on ');
    expect(deltas.some((t) => t.includes('secret thinking'))).toBe(false);
    expect(deltas.some((t) => t.includes('stdout noise'))).toBe(false);
    expect(deltas.some((t) => t.includes('subagent text'))).toBe(false);

    const fullPage = await node.peer!.call<{ items: Array<{ kind: string; tool_name?: string; text?: string }>; to_seq: number }>('session.items', {
      session_id: 'asst-1',
    });
    expect(fullPage.items.map((i) => i.kind)).toEqual(['text', 'tool_use', 'tool_result', 'text']);
    expect(fullPage.items[1]!.tool_name).toBe('Bash');
    expect(fullPage.items[3]!.text).toBe('Build is green.');

    // Failed turn emits a system notice item.
    driver.handleSessionEvent(sk, mkEv(13, { t: 'turn.completed', turnId: 't2', status: 'failed', error: { code: 'model_error', retryable: false, message: 'rate limit hit' } }));
    const afterFail = await node.peer!.call<{ items: Array<{ kind: string; text?: string }> }>('session.items', { session_id: 'asst-1' });
    expect(afterFail.items.at(-1)).toMatchObject({ kind: 'notice', text: 'Error: rate limit hit' });

    // 5. Claude-shaped Bash card sends tool_name "Bash", tool_input.command, cwd, and honors allowAlways.
    node.resolveInteraction = () => ({ allow: true, always: true });
    driver.handleSessionEvent(
      sk,
      mkEv(
        14,
        {
          t: 'request.opened',
          requestId: 'req-bash',
          kind: 'tool_approval',
          title: 'Bash: lark-cli send hi',
          risk: { writes: true },
          allowedDecisions: ['allow_once', 'allow_session', 'deny'],
          allowAlways: true,
          defaultDeny: true,
        },
        { itemId: 'tu-bash-1', native: { toolName: 'Bash', input: { command: 'lark-cli send hi' } } },
      ),
    );
    await until(() => resolvedDecisions.length === 1);
    expect(node.asked[0]).toMatchObject({
      kind: 'permission',
      session_id: 'asst-1',
      tool_name: 'Bash',
      tool_input: { command: 'lark-cli send hi' },
      tool_use_id: 'tu-bash-1',
      cwd: '/Users/demo/.persona/assistant',
      always_label: 'Always allow for this session',
    });
    expect(resolvedDecisions[0]).toEqual({
      sessionKey: sk,
      requestId: 'req-bash',
      decision: { kind: 'allow_session' },
    });

    // When allowAlways is false: omit always_label AND downgrade res.always to allow_once!
    driver.handleSessionEvent(
      sk,
      mkEv(
        15,
        {
          t: 'request.opened',
          requestId: 'req-no-always',
          kind: 'file_change',
          title: 'Edit: README.md',
          risk: { writes: true },
          allowedDecisions: ['allow_once', 'deny'],
          allowAlways: false,
          defaultDeny: true,
        },
        { itemId: 'tu-edit-1', native: { toolName: 'Edit', input: { file_path: '/Users/demo/.persona/assistant/README.md' } } },
      ),
    );
    await until(() => resolvedDecisions.length === 2);
    expect(node.asked[1]).toMatchObject({
      tool_name: 'Edit',
      tool_input: { file_path: '/Users/demo/.persona/assistant/README.md' },
      cwd: '/Users/demo/.persona/assistant',
    });
    expect(node.asked[1]!.always_label).toBeUndefined();
    expect(resolvedDecisions[1]).toEqual({
      sessionKey: sk,
      requestId: 'req-no-always',
      decision: { kind: 'allow_once' },
    });

    // Auto-resolved requests (resolver.kind === 'auto') MUST NOT open a phone card!
    driver.handleSessionEvent(
      sk,
      mkEv(16, {
        t: 'request.opened',
        requestId: 'req-auto-denied',
        kind: 'tool_approval',
        title: 'Read: ~/.ssh/id_rsa',
        risk: {},
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
        resolver: { kind: 'auto', decision: { kind: 'deny', message: 'denied' } },
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(node.asked).toHaveLength(2);

    // 6. Interrupt cancels open phone card (interaction.cancel) and settles the turn.
    let holdCard!: (r: InteractionResolution) => void;
    node.resolveInteraction = () =>
      new Promise<InteractionResolution>((r) => {
        holdCard = r;
      });
    driver.handleSessionEvent(
      sk,
      mkEv(17, {
        t: 'request.opened',
        requestId: 'req-2',
        kind: 'tool_approval',
        title: 'Wait forever',
        risk: {},
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      }),
    );
    await until(() => node.asked.length === 3);

    const intRes = await node.peer!.call<{ ok: boolean; settled: boolean }>('session.interrupt', { session_id: 'asst-1' });
    expect(intRes).toEqual({ ok: true, settled: true });
    expect(interrupted).toEqual([sk]);
    await until(() => node.all('interaction.cancel').length >= 1);
    holdCard({ dismiss: true });

    // 7. Assistant tools cannot be called from non-assistant sessions.
    const ordinary = await node.peer!.call<{ session: { session_id: string } }>('session.start', {
      session_id: 'ord-1',
      cwd: '/tmp/some-project',
      assistant: false,
    });
    await expect(
      runtime.callTool({ name: 'ask_user', args: {}, session_id: ordinary.session.session_id, assistant: true }),
    ).rejects.toThrow(/assistant MCP tools/);

    // 8. Clearing assistantPid sends empty pids map.
    driver.setWorkerPid('asst-1', 0);
    await until(() => Object.keys((node.last('runtime.assistant_pids')?.pids as Record<string, number>) ?? {}).length === 0);
  });

  it('handles question cards, phone dismiss fallback, queued sends, item clipping + full fetch, and watch backfill', async () => {
    const node = await startFakeNode();
    cleanups.push(() => node.close());

    const resolved: Array<{ requestId: string; decision: Decision }> = [];
    let fallbackCalls = 0;

    const backend: AgentsIoRuntimeBackend = {
      async sendInput() {
        return { queued: false };
      },
      async interrupt() {
        return { settled: true };
      },
      async resolveRequest(_sk, requestId, decision) {
        resolved.push({ requestId, decision });
      },
      async fallbackResolve() {
        fallbackCalls++;
        return { kind: 'allow_once' };
      },
    };

    const { runtime, driver } = createAgentsIoPersonaRuntime(backend, {
      socketPath: node.socketPath,
      pushDelayMs: 5,
    });
    cleanups.push(() => runtime.stop());
    runtime.start();
    await node.ready;

    await node.peer!.call('session.start', { session_id: 'asst-2', cwd: '/tmp/asst', assistant: true });
    const sk = driver.getSession('asst-2')!.sessionKey;

    const r1 = await node.peer!.call<{ ok?: boolean; queued?: boolean }>('session.send', {
      session_id: 'asst-2',
      text: 'first',
      client_msg_id: 'q1',
    });
    expect(r1.ok).toBe(true);
    const r2 = await node.peer!.call<{ ok?: boolean; queued?: boolean }>('session.send', {
      session_id: 'asst-2',
      text: 'second',
      client_msg_id: 'q2',
    });
    expect(r2.queued).toBe(true);

    const bigOutput = 'A'.repeat(6000);
    driver.handleSessionEvent(sk, {
      v: 1,
      sessionKey: sk,
      generation: 1,
      seq: 1,
      ts: Date.now(),
      body: { t: 'item.completed', item: { itemId: 'big1', type: 'command', title: 'cat', status: 'completed', result: { preview: bigOutput, truncated: false, isError: false } } },
    } as SessionEvent);

    await node.peer!.call('session.watch', { session_id: 'asst-2', since_seq: 1 });
    const backfill = await until(() => node.last('session.items'));
    const backItems = backfill.items as Array<{ id: string; kind: string; text: string; full_size?: number }>;
    const toolRes = backItems.find((i) => i.kind === 'tool_result')!;
    expect(toolRes.full_size).toBe(6000);
    expect(toolRes.text.length).toBeLessThan(6000);

    const pageBack = await node.peer!.call<Record<string, unknown>>('session.items', {
      session_id: 'asst-2',
      limit: 2,
    });
    expect(pageBack.has_more).toBe(true);
    expect('more_before' in pageBack).toBe(false);
    expect('from_seq' in pageBack).toBe(false);

    const rangePage = await node.peer!.call<{ items: Array<{ seq: number }>; more?: boolean }>('session.items', {
      session_id: 'asst-2',
      from_seq: 1,
      through_seq: 2,
    });
    expect(rangePage.more).toBe(false);
    expect(rangePage.items.map((i) => i.seq)).toEqual([1, 2]);

    const full = await node.peer!.call<{ id: string; text: string }>('session.item', {
      session_id: 'asst-2',
      item_id: toolRes.id,
    });
    expect(full.text).toBe(bigOutput);

    node.resolveInteraction = () => ({ answers: { 'Pick env': 'prod, staging' } });
    driver.handleSessionEvent(sk, {
      v: 1,
      sessionKey: sk,
      generation: 1,
      seq: 2,
      ts: Date.now(),
      body: {
        t: 'request.opened',
        requestId: 'q-req',
        kind: 'question',
        title: 'Choose target',
        risk: {},
        allowedDecisions: ['answer', 'deny'],
        allowAlways: false,
        defaultDeny: true,
        questions: [{ id: 'env', text: 'Pick env', multiSelect: true, options: [{ label: 'prod' }, { label: 'staging' }] }],
      },
    } as SessionEvent);
    await until(() => resolved.length === 1);
    expect(resolved[0]).toEqual({
      requestId: 'q-req',
      decision: { kind: 'answer', answers: { env: ['prod', 'staging'] } },
    });

    node.resolveInteraction = () => ({ dismiss: true });
    driver.handleSessionEvent(sk, {
      v: 1,
      sessionKey: sk,
      generation: 1,
      seq: 3,
      ts: Date.now(),
      body: {
        t: 'request.opened',
        requestId: 'd-req',
        kind: 'tool_approval',
        title: 'Confirm local',
        risk: {},
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      },
    } as SessionEvent);
    await until(() => resolved.length === 2);
    expect(fallbackCalls).toBe(1);
    expect(resolved[1]).toEqual({ requestId: 'd-req', decision: { kind: 'allow_once' } });
  });

  it('sends unique inputIds across multiple turns and restarts, exempts persona-runtime from LoopGuard, warns/suppresses missing agent tools, and enforces bypassPermissions/acceptEdits', async () => {
    // 1. LoopGuard exemption: 15 consecutive inputs from external:persona-runtime never trip the pair limit!
    const guard = new LoopGuard({ mode: 'enforce', pair: { maxTurns: 10, windowMs: 15 * 60_000 }, exemptPrincipals: [PERSONA_RUNTIME_PRINCIPAL_ID] });
    for (let i = 1; i <= 15; i++) {
      const trip = guard.check({
        inputId: `pr_${i}`,
        content: [{ type: 'text', text: `msg ${i}` }],
        origin: { kind: 'peer', principal: { id: PERSONA_RUNTIME_PRINCIPAL_ID, labels: ['external'] }, evidence: 'device_only', via: 'persona-runtime' },
        replyRoute: null,
      });
      expect(trip).toBeUndefined();
    }

    // 2. defaultSocketPath expands ~, relative PERSONA_HOME, and explicit PERSONA_RUNTIME_SOCKET.
    expect(defaultSocketPath({ PERSONA_RUNTIME_SOCKET: '/custom/r.sock', PERSONA_HOME: '/ignored' })).toBe('/custom/r.sock');
    expect(defaultSocketPath({ PERSONA_RUNTIME_SOCKET: '~/custom.sock' })).toBe(join(homedir(), 'custom.sock'));
    expect(defaultSocketPath({ PERSONA_HOME: '/srv/persona' })).toBe('/srv/persona/runtime.sock');
    expect(defaultSocketPath({ PERSONA_HOME: '~/.my-persona' })).toBe(join(homedir(), '.my-persona', 'runtime.sock'));
    expect(defaultSocketPath({ PERSONA_HOME: 'rel-persona' })).toBe(join(homedir(), 'rel-persona', 'runtime.sock'));

    // 3. Helper unit checks.
    const gateTools: HubTool[] = [
      { name: 'lark_send', description: 'Send via Lark', shell: { command: 'lark-cli', path: '/opt/skills/lark.sh' } },
    ];
    expect(matchShellGateTool('lark-cli send hi', gateTools)?.tool.name).toBe('lark_send');
    expect(matchShellGateTool('bash /opt/skills/lark.sh --help', gateTools)?.tool.name).toBe('lark_send');
    expect(matchShellGateTool('git status', gateTools)).toBeUndefined();
    expect(isInsideDir('/tmp/mem/notes.md', '/tmp/mem', '/tmp/work')).toBe(true);
    expect(isInsideDir('../etc/passwd', '/tmp/mem', '/tmp/mem')).toBe(false);
    expect(pageItems([], { from_seq: 1, through_seq: 5 }, { history: 'h', toSeq: 0 }).more).toBe(false);

    // 4. Full module test with realistic deduping kernel + persistent records/logs + agent.tools check.
    const node = await startFakeNode({
      features: ['assistant_pids', 'prefer_running', 'session_live', 'assistant_command_gate'],
      tools: [
        { name: 'ask_user', description: 'Ask user on phone' },
        { name: 'lark_send', description: 'Gated Lark send', shell: { command: 'lark-cli' } },
      ],
    });
    cleanups.push(() => node.close());

    const sharedRecords = new Map<string, string>();
    const sharedLogs = new Map<string, SessionEvent[]>();
    let exposeTools = false;
    const fk = createRealisticFakeKernel({
      records: sharedRecords,
      eventLogs: sharedLogs,
      agentTools: () => (exposeTools ? ['persona_assistant_tools', 'persona_assistant_call'] : []),
    });

    const cfg = personaRuntimeModule.config!.resolve(
      { socketPath: node.socketPath, agent: 'brain' },
      { substitute: (s) => s, path: (p) => p, valueAt: () => undefined, fail: (m) => { throw new Error(m); }, harnesses: [] } as never,
    );

    const inst = await personaRuntimeModule.setup(fk.kernel, cfg);
    await inst.start!();
    cleanups.push(async () => {
      await inst.stop?.();
    });
    await node.ready;

    // Warned at start because agents.brain.tools is empty.
    expect(fk.logs.some((l) => l.level === 'warn' && l.msg.includes('agents.brain.tools'))).toBe(true);
    expect((node.hello?.caps as Record<string, boolean>)?.supervision_policy).toBe(true);
    await until(() => inst.offeredTools?.().length === 2);

    // Start session in plan mode with supervision_instructions.
    await node.peer!.call('session.start', {
      session_id: 'sup-1',
      cwd: '/tmp/work',
      assistant: true,
      permission_mode: 'plan',
      supervision_instructions: 'Always verify tests.',
    });
    expect(fk.instructionsMap.get('persona-rt:sup-1')).toBe('Always verify tests.');
    expect(fk.openedLanes[0]!.opts?.loopGuardExemptPrincipals).toEqual([PERSONA_RUNTIME_PRINCIPAL_ID]);

    // Message 1: with tools disabled on agent, tool hint is suppressed from <persona-context>.
    await node.peer!.call('session.send', {
      session_id: 'sup-1',
      text: 'First message',
      mode: 'default',
      memory_dir: '/tmp/mem',
    });
    expect(fk.inputRecords).toHaveLength(1);
    expect(typeof fk.inputRecords[0]!.input.inputId).toBe('string');
    expect(fk.inputRecords[0]!.input.inputId.length).toBeGreaterThan(0);
    const firstTextBlock = fk.inputRecords[0]!.input.content.find((c) => c.type === 'text') as { text: string };
    expect(firstTextBlock.text).not.toContain('persona_assistant_call');

    // Emit non-final + final snapshot & complete turn 1 -> only ONE assistant reply!
    fk.subscribers.get('persona-rt:sup-1')!.push({
      v: 1,
      sessionKey: 'persona-rt:sup-1',
      generation: 1,
      seq: fk.kernel.head('persona-rt:sup-1') + 1,
      ts: Date.now(),
      body: { t: 'text.snapshot', text: 'Reply 1', final: false },
    } as SessionEvent);
    fk.subscribers.get('persona-rt:sup-1')!.push({
      v: 1,
      sessionKey: 'persona-rt:sup-1',
      generation: 1,
      seq: fk.kernel.head('persona-rt:sup-1') + 1,
      ts: Date.now(),
      body: { t: 'text.snapshot', text: 'Reply 1', final: true },
    } as SessionEvent);
    fk.subscribers.get('persona-rt:sup-1')!.push({
      v: 1,
      sessionKey: 'persona-rt:sup-1',
      generation: 1,
      seq: fk.kernel.head('persona-rt:sup-1') + 1,
      ts: Date.now(),
      body: { t: 'turn.completed', turnId: 't1', status: 'completed' },
    } as SessionEvent);

    // Message 2 (WITHOUT client_msg_id) MUST NOT be dropped as duplicate — gets fresh inputId!
    exposeTools = true;
    const pngBase64 = Buffer.from('fake-png-bytes').toString('base64');
    await node.peer!.call('session.send', {
      session_id: 'sup-1',
      text: 'Second message',
      images: [{ mime: 'image/png', data: pngBase64 }],
      mode: 'bypassPermissions',
      memory_dir: '/tmp/mem',
    });
    expect(fk.inputRecords).toHaveLength(2);
    expect(fk.inputRecords[1]!.input.inputId).not.toBe(fk.inputRecords[0]!.input.inputId);
    expect(fk.blobs).toEqual([{ mime: 'image/png', size: 14 }]);
    const secondTextBlock = fk.inputRecords[1]!.input.content.find((c) => c.type === 'text') as { text: string };
    expect(secondTextBlock.text).toContain('persona_assistant_call');

    // Resolver in bypassPermissions:
    // - file_change & non-Bash tools are auto-allowed directly!
    expect(
      inst.hooks?.resolver?.(
        { sessionKey: 'persona-rt:sup-1' } as never,
        { requestId: 'r-bypass-file', kind: 'file_change', title: 'Edit: a.ts', risk: { writes: true }, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true } as never,
        { toolName: 'Edit', input: { file_path: '/tmp/work/a.ts' } },
      ),
    ).toEqual({ kind: 'auto', decision: { kind: 'allow_once' } });
    // - Bash with assistant_command_gate routes to Persona node so node command gate runs!
    expect(
      inst.hooks?.resolver?.(
        { sessionKey: 'persona-rt:sup-1' } as never,
        { requestId: 'r-bypass-bash', kind: 'tool_approval', title: 'Bash: git status', risk: {}, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true } as never,
        { toolName: 'Bash', input: { command: 'git status' } },
      ),
    ).toEqual({ kind: 'human', principals: [PERSONA_RUNTIME_PRINCIPAL_ID], routes: [] });
    // - Shell command matching command-gate tool is intercepted via structured native.input.command (no inputPreview)!
    expect(
      inst.hooks?.resolver?.(
        { sessionKey: 'persona-rt:sup-1' } as never,
        { requestId: 'r-gate', kind: 'tool_approval', title: 'Bash: lark-cli send hi', risk: {}, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true } as never,
        { toolName: 'Bash', input: { command: 'lark-cli send hi' } },
      ),
    ).toMatchObject({ kind: 'auto', decision: { kind: 'deny' } });

    // Switch to acceptEdits mid-turn via session.modes (must NOT throw busy!).
    const mRes = await node.peer!.call<{ ok: boolean; permission_mode?: string; effort?: string }>('session.modes', {
      session_id: 'sup-1',
      permission_mode: 'acceptEdits',
      effort: 'high',
    });
    expect(mRes).toEqual({ ok: true, permission_mode: 'acceptEdits', effort: 'high' });
    // A run-config refusal (feature session.config: an effort the harness does not take) drops the effort, never the call.
    fk.setRunConfigRefusal((o) => ((o as { effort?: string }).effort === 'ultra' ? 'effort_unknown' : undefined));
    const setsBefore = fk.runConfigs.length;
    expect((await node.peer!.call<{ ok: boolean }>('session.modes', { session_id: 'sup-1', permission_mode: 'acceptEdits', effort: 'ultra' })).ok).toBe(true);
    expect(fk.runConfigs.slice(setsBefore).map((r) => r.o)).toEqual([{ mode: 'default', profile: null }]);
    expect(fk.logs.some((l) => l.msg.includes('effort_unknown'))).toBe(true);
    fk.setRunConfigRefusal(undefined);
    expect(
      inst.hooks?.resolver?.(
        { sessionKey: 'persona-rt:sup-1' } as never,
        { requestId: 'r-accept-file', kind: 'file_change', title: 'Edit: b.ts', risk: { writes: true }, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true } as never,
        { toolName: 'Edit', input: { file_path: '/tmp/work/b.ts' } },
      ),
    ).toEqual({ kind: 'auto', decision: { kind: 'allow_once' } });

    // Changing supervision_instructions while busy MUST be refused with code 'busy'.
    await expect(
      node.peer!.call('session.send', {
        session_id: 'sup-1',
        text: 'Try change policy while busy',
        supervision_instructions: 'Different policy',
      }),
    ).rejects.toMatchObject({ code: 'busy' });

    // Real interrupt waits for turn.completed { status: 'interrupted' } before returning settled: true!
    const intRes = await node.peer!.call<{ ok: boolean; settled?: boolean }>('session.interrupt', { session_id: 'sup-1' });
    expect(intRes).toEqual({ ok: true, settled: true });

    // Clearing supervision_instructions with "" clears authoritative policy once idle.
    await node.peer!.call('session.send', {
      session_id: 'sup-1',
      text: 'Now idle',
      supervision_instructions: '',
    });
    expect(fk.instructionsMap.get('persona-rt:sup-1')).toBeNull();
    fk.subscribers.get('persona-rt:sup-1')!.push({
      v: 1,
      sessionKey: 'persona-rt:sup-1',
      generation: 1,
      seq: fk.kernel.head('persona-rt:sup-1') + 1,
      ts: Date.now(),
      body: { t: 'text.snapshot', text: 'Persisted reply', final: false },
    } as SessionEvent);
    fk.subscribers.get('persona-rt:sup-1')!.push({
      v: 1,
      sessionKey: 'persona-rt:sup-1',
      generation: 1,
      seq: fk.kernel.head('persona-rt:sup-1') + 1,
      ts: Date.now(),
      body: { t: 'text.snapshot', text: 'Persisted reply', final: true },
    } as SessionEvent);
    fk.subscribers.get('persona-rt:sup-1')!.push({
      v: 1,
      sessionKey: 'persona-rt:sup-1',
      generation: 1,
      seq: fk.kernel.head('persona-rt:sup-1') + 1,
      ts: Date.now(),
      body: { t: 'turn.completed', turnId: 't3', status: 'completed' },
    } as SessionEvent);

    // Refused / observe_only input returns RpcError with delivered: 'none' and is skipped in replay!
    fk.setNextInputOverride({ ok: false, reason: 'rate_limited' });
    await expect(node.peer!.call('session.send', { session_id: 'sup-1', text: 'Blocked' })).rejects.toMatchObject({
      code: 'input_refused',
      data: { delivered: 'none' },
    });
    fk.setNextInputOverride({ ok: true, disposition: 'observe_only' });
    await expect(node.peer!.call('session.send', { session_id: 'sup-1', text: 'Observe only' })).rejects.toMatchObject({
      code: 'observe_only',
      data: { delivered: 'none' },
    });
    fk.setNextInputOverride(undefined);

    // Simulate daemon restart: stop old instance, start fresh instance over the same records + eventLogs!
    const oldPeer = node.peer;
    await inst.stop!();
    node.events.length = 0;
    const fk2 = createRealisticFakeKernel({ records: sharedRecords, eventLogs: sharedLogs });
    const inst2 = await personaRuntimeModule.setup(fk2.kernel, cfg);
    await inst2.start!();
    cleanups.push(async () => {
      await inst2.stop?.();
    });
    await until(() => {
      if (!node.peer || node.peer === oldPeer || node.peer.isClosed) return false;
      const rows = node.last('runtime.sessions')?.sessions as Array<{ session_id: string }> | undefined;
      return rows?.some((r) => r.session_id === 'sup-1');
    });

    // Replayed items must NOT duplicate Persisted reply and must NOT include observe_only input!
    const rehydrated = await node.peer!.call<{ items: Array<{ role: string; text?: string }> }>('session.items', { session_id: 'sup-1' });
    expect(rehydrated.items.filter((i) => i.text === 'Persisted reply')).toHaveLength(1);
    expect(rehydrated.items.some((i) => i.text === 'Observe only')).toBe(false);

    // First message AFTER daemon restart MUST succeed (not dropped as duplicate)!
    await node.peer!.call('session.send', { session_id: 'sup-1', text: 'After restart message' });
    expect(fk2.inputRecords).toHaveLength(1);
    const afterRestart = await node.peer!.call<{ items: Array<{ text?: string }> }>('session.items', { session_id: 'sup-1' });
    expect(afterRestart.items.at(-1)?.text).toBe('After restart message');
    await inst2.stop!();
  });

  it('retries resumable interaction cards on node_gone before succeeding', async () => {
    const node = await startFakeNode();
    cleanups.push(() => node.close());

    let attempts = 0;
    node.resolveInteraction = () => {
      attempts++;
      if (attempts === 1) throw new RpcError('no hub connected', 'node_gone');
      return { allow: true };
    };

    const resolved: Decision[] = [];
    const { runtime, driver } = createAgentsIoPersonaRuntime(
      {
        async sendInput() {},
        async interrupt() { return { settled: true }; },
        async resolveRequest(_sk, _rid, dec) { resolved.push(dec); },
      },
      { socketPath: node.socketPath, askRetryMs: 20, askResumeWaitMs: 2000 },
    );
    runtime.start();
    cleanups.push(async () => runtime.stop());
    await node.ready;

    await node.peer!.call('session.start', { session_id: 'retry-1', cwd: '/tmp/a', assistant: true });
    driver.handleSessionEvent('persona-rt:retry-1', {
      v: 1,
      sessionKey: 'persona-rt:retry-1',
      generation: 1,
      seq: 1,
      ts: Date.now(),
      body: { t: 'request.opened', requestId: 'req-retry', kind: 'tool_approval', title: 'Retry me', risk: {}, allowedDecisions: ['allow_once'], allowAlways: false, defaultDeny: true },
    } as SessionEvent);

    await until(() => resolved.length === 1);
    expect(attempts).toBe(2);
    expect(node.asked[0]!.id).toBe(node.asked[1]!.id);
    expect(resolved[0]).toEqual({ kind: 'allow_once' });
  });

  it('attests real lane harness worker PID, enforces structured/symlink/case-folded deny_read_paths + native disallowedTools, handles busy session.modes, and isolates inbox lanes', async () => {
    // 1. Structured, symlink, directory-self, case-folded, $HOME, and @path matching checks.
    const tmp = tmpDir('aio-inbox-deny-');
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    const secretDir = join(tmp, 'SecretDir');
    mkdirSync(secretDir, { recursive: true });
    const secretFile = join(secretDir, 'token.json');
    writeFileSync(secretFile, '{"tok":"secret"}');
    const linkToSecret = join(tmp, 'harmless-link');
    symlinkSync(secretDir, linkToSecret);

    expect(clampInboxMode('auto')).toBe('default');
    expect(clampInboxMode('plan')).toBe('default');
    expect(clampInboxMode('bypassPermissions')).toBe('default');
    expect(clampInboxMode('default')).toBe('default');

    // Directory glob `/dir/**` denies `/dir` itself AND symlinked target AND case-folded path!
    expect(matchesDenyReadPaths(undefined, 'Grep: token', [`${secretDir}/**`], tmp, { toolName: 'Grep', input: { pattern: 'token', path: secretDir } })).toBe(`${secretDir}/**`);
    expect(matchesDenyReadPaths(undefined, 'Grep: token', [`${secretDir}/**`], tmp, { toolName: 'Grep', input: { pattern: 'token', path: join(linkToSecret, 'token.json') } })).toBe(`${secretDir}/**`);
    expect(matchesDenyReadPaths(undefined, 'Read: file', [`${secretDir.toLowerCase()}/**`], tmp, { toolName: 'Read', input: { file_path: secretFile } })).toBe(`${secretDir.toLowerCase()}/**`);
    // Claude Code Grep { pattern: 'token', path: '~/.ssh' } with title "Grep: token" and NO inputPreview!
    expect(matchesDenyReadPaths(undefined, 'Grep: token', [join(homedir(), '.ssh') + '/**'], tmp, { toolName: 'Grep', input: { pattern: 'token', path: '~/.ssh' } })).toBe(join(homedir(), '.ssh') + '/**');
    // Native Claude Code disallowedTools rules include Read/Grep/Glob/Edit/Write for both dir and dir/**.
    const nativeRules = inboxDenyDisallowedTools([`${secretDir}/**`]);
    expect(nativeRules.some((r) => r.startsWith('Read(//') && r.endsWith('/**)') && r.includes('SecretDir'))).toBe(true);
    expect(nativeRules.some((r) => r.startsWith('Grep(//') && r.includes('SecretDir'))).toBe(true);

    // 2. Full module test with realistic FakeNode token/freshness/PID validation and realistic FakeKernel!
    const node = await startFakeNode({
      features: ['assistant_pids', 'prefer_running', 'session_live', 'assistant_command_gate'],
      tools: [
        { name: 'ask_user', description: 'Ask user on phone' },
        { name: 'phone_notify', description: 'Notify phone' },
      ],
    });
    cleanups.push(() => node.close());

    let offeredByInst: (() => readonly string[]) | undefined;
    const fk = createRealisticFakeKernel({
      agentTools: () => [...(offeredByInst?.() ?? [])],
    });
    const cfg = personaRuntimeModule.config!.resolve(
      { socketPath: node.socketPath },
      { substitute: (s) => s, path: (p) => p, valueAt: () => undefined, fail: (m) => { throw new Error(m); }, harnesses: [] } as never,
    );
    const inst = await personaRuntimeModule.setup(fk.kernel, cfg);
    offeredByInst = inst.offeredTools;
    // Offered immediately before start()/connect so kernel.agents.tools() and initial HostMcpServer
    // tools/list see both assistant tools without false boot warnings or cold-start caching races.
    expect(inst.offeredTools?.()).toEqual(['persona_assistant_tools', 'persona_assistant_call']);
    await inst.start!();
    expect(fk.logs.some((l) => l.level === 'warn' && l.msg.includes('has no tools configured'))).toBe(false);
    cleanups.push(async () => {
      await inst.stop?.();
    });
    await node.ready;

    // Capabilities: assistant + inbox_policy + assistant_environment + modes, NEVER remote_agent.
    const caps = node.hello?.caps as Record<string, boolean>;
    expect(caps.assistant).toBe(true);
    expect(caps.inbox_policy).toBe(true);
    expect(caps.assistant_environment).toBe(true);
    expect(caps.modes).toBe(true);
    expect(caps.remote_agent).toBeUndefined();
    await until(() => inst.offeredTools?.().length === 2);

    const policy = {
      deny_read_paths: [`${secretDir}/**`, join(homedir(), '.ssh') + '/**'],
      forbid_elicitation: true,
      force_command_ask: true,
    };

    // Real node starts without session_id or plan mode (mode defaults/clamps to default); issue single-use fresh token.
    node.issueOriginToken('tok-start-1', { fresh: true });
    const started = await node.peer!.call<{ session: { session_id: string; permission_mode?: string } }>('session.start', {
      cwd: tmp,
      assistant: true,
      origin: 'inbox',
      origin_token: 'tok-start-1',
      inbox_policy: policy,
      env: { PERSONA_SPACE: 'inbox', PATH: '/tmp/assistant-bin:/usr/bin' },
    });
    const sid = started.session.session_id;
    const inboxKey = `persona-rt-inbox:${sid}`;
    expect(started.session.permission_mode).toBe('default');

    // Attested PID MUST equal the real lane harness PID (not a placeholder process)!
    expect(node.attestCalls).toHaveLength(1);
    const att1 = node.attestCalls[0]!;
    expect(att1.session_id).toBe(sid);
    expect(att1.worker_pid).toBe(fk.lanePids.get(inboxKey));
    expect(fk.openedLanes[0]!.sessionKey).toBe(inboxKey);
    expect(fk.openedLanes[0]!.opts?.eager).toBe(true);
    expect(fk.openedLanes[0]!.opts?.disallowedTools?.length).toBeGreaterThan(0);
    expect(fk.instructionsMap.get(inboxKey)).toContain('deny_read_paths');

    // Start a turn so the inbox lane is BUSY, then call session.modes -> MUST NOT throw busy!
    node.issueOriginToken('tok-send-1', { sessionId: sid });
    await node.peer!.call('session.send', {
      session_id: sid,
      text: 'Inspect incoming mail',
      origin: 'inbox',
      origin_token: 'tok-send-1',
      inbox_policy: policy,
    });
    expect(fk.busySessions.has(inboxKey)).toBe(true);

    node.issueOriginToken('tok-mode-busy', { sessionId: sid });
    const modeRes = await node.peer!.call<{ ok: boolean; permission_mode?: string; effort?: string }>('session.modes', {
      session_id: sid,
      permission_mode: 'auto',
      effort: 'medium',
      origin: 'inbox',
      origin_token: 'tok-mode-busy',
      inbox_policy: policy,
    });
    expect(modeRes.permission_mode).toBe('default');
    expect(modeRes.effort).toBe('medium');

    // Enforce all 3 inbox_policy rules with real Claude-shaped request.opened (NO inputPreview, structured native)!
    // (a) deny_read_paths on Grep ~/.ssh with title "Grep: token"
    expect(
      inst.hooks?.resolver?.(
        { sessionKey: inboxKey } as never,
        { requestId: 'r-grep', kind: 'tool_approval', title: 'Grep: token', risk: {}, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true } as never,
        { toolName: 'Grep', input: { pattern: 'token', path: '~/.ssh' } },
      ),
    ).toMatchObject({ kind: 'auto', decision: { kind: 'deny' } });
    // (b) forbid_elicitation
    expect(
      inst.hooks?.resolver?.(
        { sessionKey: inboxKey } as never,
        { requestId: 'r-q', kind: 'question', title: 'Need input', risk: {}, allowedDecisions: ['answer', 'deny'], allowAlways: false, defaultDeny: true } as never,
      ),
    ).toMatchObject({ kind: 'auto', decision: { kind: 'deny' } });
    const visibleTools = (await inst.tools!.persona_assistant_tools!({ sessionKey: inboxKey, args: {} })) as { tools: Array<{ name: string }> };
    expect(visibleTools.tools.map((t) => t.name)).toEqual(['phone_notify']);
    await expect(
      inst.tools!.persona_assistant_call!({ sessionKey: inboxKey, args: { name: 'ask_user', args: {} } }),
    ).rejects.toThrow(/forbid_elicitation/);
    // (c) force_command_ask routes Bash to human, and card shape is Bash + tool_input.command + cwd!
    expect(
      inst.hooks?.resolver?.(
        { sessionKey: inboxKey } as never,
        { requestId: 'r-cmd', kind: 'tool_approval', title: 'Bash: ls -la', risk: {}, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true } as never,
        { toolName: 'Bash', input: { command: 'ls -la' } },
      ),
    ).toEqual({ kind: 'human', principals: [PERSONA_RUNTIME_PRINCIPAL_ID], routes: [] });

    fk.subscribers.get(inboxKey)!.push({
      v: 1,
      sessionKey: inboxKey,
      generation: 1,
      seq: 10,
      ts: Date.now(),
      body: {
        t: 'request.opened',
        requestId: 'r-cmd-live',
        kind: 'tool_approval',
        title: 'Bash: ls -la',
        risk: {},
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
        resolver: { kind: 'human', principals: [PERSONA_RUNTIME_PRINCIPAL_ID], routes: [] },
      },
      native: { toolName: 'Bash', input: { command: 'ls -la' } },
    } as SessionEvent);
    await until(() => node.asked.length === 1);
    expect(node.asked[0]).toMatchObject({
      kind: 'permission',
      tool_name: 'Bash',
      tool_input: { command: 'ls -la' },
      cwd: tmp,
    });

    // Complete turn, then test restart_worker: true -> resets lane, spawns fresh real worker PID, and re-attests!
    fk.subscribers.get(inboxKey)!.push({
      v: 1,
      sessionKey: inboxKey,
      generation: 1,
      seq: 11,
      ts: Date.now(),
      body: { t: 'turn.completed', turnId: 't1', status: 'completed' },
    } as SessionEvent);

    node.issueOriginToken('tok-restart-2', { sessionId: sid });
    await node.peer!.call('session.send', {
      session_id: sid,
      text: 'Summarize this external email',
      origin: 'inbox',
      origin_token: 'tok-restart-2',
      inbox_policy: policy,
      restart_worker: true,
    });
    const attLast = node.attestCalls.at(-1)!;
    expect(attLast.origin_token).toBe('tok-restart-2');
    expect(attLast.worker_pid).toBe(fk.lanePids.get(inboxKey));
    expect(attLast.worker_pid).not.toBe(att1.worker_pid);
    expect(fk.openedLanes[0]!.opts).toMatchObject({
      allowedMcpTools: ['persona_assistant_tools', 'persona_assistant_call'],
      isolatedPosture: true,
    });

    // Partial streamed text on an interrupted turn is preserved as an assistant item before Interrupted notice.
    fk.subscribers.get(inboxKey)!.push({
      v: 1,
      sessionKey: inboxKey,
      generation: 1,
      seq: 20,
      ts: Date.now(),
      body: { t: 'text.delta', delta: 'Partial summary before stop', stream: 'answer' },
    } as SessionEvent);
    fk.subscribers.get(inboxKey)!.push({
      v: 1,
      sessionKey: inboxKey,
      generation: 1,
      seq: 21,
      ts: Date.now(),
      body: { t: 'turn.completed', turnId: 't2', status: 'interrupted' },
    } as SessionEvent);
    await until(() => !fk.busySessions.has(inboxKey));
    const afterInt = await node.peer!.call<{ items: Array<{ role: string; kind: string; text?: string }> }>('session.items', { session_id: sid });
    expect(afterInt.items.slice(-2)).toMatchObject([
      { role: 'assistant', kind: 'text', text: 'Partial summary before stop' },
      { role: 'system', kind: 'notice', text: 'Interrupted' },
    ]);

    // input.rejected with reason 'interrupted' emits 'Message not delivered.' (NOT duplicate 'Error: interrupted').
    fk.subscribers.get(inboxKey)!.push({
      v: 1,
      sessionKey: inboxKey,
      generation: 1,
      seq: 22,
      ts: Date.now(),
      body: { t: 'input.rejected', inputIds: ['in-int'], reason: 'interrupted' },
    } as SessionEvent);
    // input.rejected with real failure reason DOES append Error notice.
    fk.subscribers.get(inboxKey)!.push({
      v: 1,
      sessionKey: inboxKey,
      generation: 1,
      seq: 23,
      ts: Date.now(),
      body: { t: 'input.rejected', inputIds: ['in-fail'], reason: 'start_failed: claude binary not found' },
    } as SessionEvent);
    await new Promise((r) => setTimeout(r, 25));
    const afterRej = await node.peer!.call<{ items: Array<{ kind: string; text?: string }> }>('session.items', { session_id: sid });
    expect(afterRej.items.some((i) => i.text === 'Error: interrupted')).toBe(false);
    expect(afterRej.items.some((i) => i.text === 'Message not delivered.')).toBe(true);
    expect(afterRej.items.at(-1)).toMatchObject({ kind: 'notice', text: 'Error: start_failed: claude binary not found' });

    // Failed inbox start with supervision_instructions MUST leave no persisted meta or leftover instructions!
    await expect(
      node.peer!.call('session.start', {
        session_id: 'inbox-bad-tok',
        cwd: tmp,
        assistant: true,
        origin: 'inbox',
        origin_token: 'invalid-unissued-token',
        inbox_policy: policy,
        supervision_instructions: 'Should be rolled back',
      }),
    ).rejects.toThrow();
    expect(fk.records.get('sessions') ?? '').not.toContain('inbox-bad-tok');
    expect(fk.instructionsMap.get('persona-rt-inbox:inbox-bad-tok')).toBeNull();

    // Inbox memory_dir writes MUST NOT be auto-allowed (route to human card instead)!
    expect(
      inst.hooks?.resolver?.(
        { sessionKey: inboxKey } as never,
        { requestId: 'r-mem', kind: 'file_change', title: 'Write: memory.md', risk: { writes: true }, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true } as never,
        { toolName: 'Write', input: { file_path: join(tmp, 'mem', 'note.md') } },
      ),
    ).toEqual({ kind: 'human', principals: [PERSONA_RUNTIME_PRINCIPAL_ID], routes: [] });

    // Inbox send with changed supervision_instructions AND changed env MUST rebuild FIRST and attest the NEW PID!
    const pidBeforeRoleChange = fk.lanePids.get(inboxKey);
    node.issueOriginToken('tok-role-env', { sessionId: sid });
    await node.peer!.call('session.send', {
      session_id: sid,
      text: 'Follow updated role',
      origin: 'inbox',
      origin_token: 'tok-role-env',
      inbox_policy: policy,
      memory_dir: join(tmp, 'mem'),
      supervision_instructions: 'New inbox role',
      env: { PERSONA_SPACE: 'inbox', PERSONA_GATE_LEASE: 'lease-2' },
    });
    const attAfterRoleChange = node.attestCalls.at(-1)!;
    expect(attAfterRoleChange.origin_token).toBe('tok-role-env');
    expect(attAfterRoleChange.worker_pid).toBe(fk.lanePids.get(inboxKey));
    expect(attAfterRoleChange.worker_pid).not.toBe(pidBeforeRoleChange);

    // Mid-turn input.rejected MUST NOT clear active turn busy or streamText!
    fk.subscribers.get(inboxKey)!.push({
      v: 1,
      sessionKey: inboxKey,
      generation: 1,
      seq: 30,
      ts: Date.now(),
      body: { t: 'turn.started', turnId: 't-live', inputIds: ['in-live'], replyRoute: null },
    } as SessionEvent);
    fk.subscribers.get(inboxKey)!.push({
      v: 1,
      sessionKey: inboxKey,
      generation: 1,
      seq: 31,
      ts: Date.now(),
      body: { t: 'text.delta', delta: 'Streaming live', stream: 'answer' },
    } as SessionEvent);
    fk.subscribers.get(inboxKey)!.push({
      v: 1,
      sessionKey: inboxKey,
      generation: 1,
      seq: 32,
      ts: Date.now(),
      body: { t: 'input.rejected', inputIds: ['other-in'], reason: 'policy_error: unrelated' },
    } as SessionEvent);
    fk.subscribers.get(inboxKey)!.push({
      v: 1,
      sessionKey: inboxKey,
      generation: 1,
      seq: 33,
      ts: Date.now(),
      body: { t: 'turn.completed', turnId: 't-live', status: 'interrupted' },
    } as SessionEvent);
    await until(() => !fk.busySessions.has(inboxKey));
    const afterMidRej = await node.peer!.call<{ items: Array<{ role: string; kind: string; text?: string }> }>('session.items', { session_id: sid });
    expect(afterMidRej.items.some((i) => i.role === 'assistant' && i.text === 'Streaming live')).toBe(true);

    await inst.stop!();
  });

  it('maps harness kind to runtime.hello.agent and session rows, warns when unmapped, and strips bare persona-context without double-wrapping', async () => {
    // 1. Direct unit checks on stripPersonaContext (matching Persona compat.StripSnapshotBlocks)
    const { stripPersonaContext, mapHarnessKindToPersonaAgent } = await import('../src/index.js');
    expect(mapHarnessKindToPersonaAgent('claude-code')).toBe('claude');
    expect(mapHarnessKindToPersonaAgent('codex')).toBe('codex');
    expect(mapHarnessKindToPersonaAgent('acp')).toBeUndefined();

    expect(stripPersonaContext('<persona-context>\n- 现在：x\n</persona-context>\n\nHello')).toBe('Hello');
    expect(
      stripPersonaContext(
        '<persona-context>\n<persona-context>\ninner\n</persona-context>\n\ntools\n</persona-context>\n\nHello',
      ),
    ).toBe('Hello');
    const handoff = '<persona-context kind="context" title="接上旧主对话" url="">\n摘要正文\n</persona-context>\n今天有什么安排';
    expect(stripPersonaContext(`<persona-context>\n- 现在：x\n</persona-context>\n\n${handoff}`)).toBe(handoff);

    // 2. Full module test with claude-code harness -> hello.agent === 'claude' and session.agent === 'claude'
    const node = await startFakeNode({
      features: ['assistant_pids', 'prefer_running', 'session_live'],
      tools: [{ name: 'ask_user', description: 'Ask user' }],
    });
    cleanups.push(() => node.close());

    const fk = createRealisticFakeKernel();
    const resolveCtx = (harnessUse: string) =>
      ({
        substitute: (s: string) => s,
        path: (p: string) => p,
        valueAt: (k: string) => {
          if (k === 'defaultAgent') return 'assistant';
          if (k === 'agents') return { assistant: { harness: 'main', tools: ['persona_assistant_tools', 'persona_assistant_call'] } };
          if (k === 'harnesses') return { main: { use: harnessUse } };
          return undefined;
        },
        fail: (m: string) => {
          throw new Error(m);
        },
        harnesses: [],
      }) as never;

    const cfgClaude = personaRuntimeModule.config!.resolve(
      { socketPath: node.socketPath, agent: 'assistant' },
      resolveCtx('claude-code'),
    );
    expect(cfgClaude.personaAgent).toBe('claude');
    expect(
      personaRuntimeModule.config!.resolve({ socketPath: node.socketPath, agent: 'assistant' }, resolveCtx('codex')).personaAgent,
    ).toBe('codex');

    const inst = await personaRuntimeModule.setup(fk.kernel, cfgClaude);
    await inst.start!();
    cleanups.push(async () => {
      await inst.stop?.();
    });
    await node.ready;

    expect(node.hello?.agent).toBe('claude');
    expect(fk.logs.some((l) => l.level === 'warn' && l.msg.includes('unknown_engine'))).toBe(false);

    // Prepare-style empty session.start (assistant.segment.prepare path)
    const started = await node.peer!.call<{ session: { session_id: string; agent?: string; status: string } }>('session.start', {
      cwd: '/tmp/assistant',
      assistant: true,
      permission_mode: 'default',
    });
    expect(started.session.agent).toBe('claude');
    expect(started.session.status).toBe('idle');

    // Message 1: carry summary (attributed) in text + bare <persona-context> in context + bare block in text
    await node.peer!.call('session.send', {
      session_id: started.session.session_id,
      text: `<persona-context>\n- extra bare\n</persona-context>\n\n${handoff}`,
      context: '<persona-context>\n- 现在：2026-12-03\n</persona-context>',
      assistant: true,
      supervision_instructions: '',
      client_msg_id: 'cm-1',
    });

    // Follow-up message 2 while turn 1 is still active (simulates back-to-back send after segment.check)
    const send2 = await node.peer!.call<{ queued?: boolean; ok?: boolean }>('session.send', {
      session_id: started.session.session_id,
      text: 'Second follow-up',
      context: '<persona-context>\n- 现在：2026-12-03 20:42\n</persona-context>',
      assistant: true,
      supervision_instructions: '',
      client_msg_id: 'cm-2',
    });
    expect(send2.queued).toBe(true);

    // Model input MUST NOT double-wrap params.context in nested <persona-context> tags
    const firstBlock = fk.inputRecords[0]!.input.content[0]!;
    const modelText1 = firstBlock.type === 'text' ? firstBlock.text : '';
    expect(modelText1).not.toContain('<persona-context>\n<persona-context>');
    expect(modelText1).toContain('- 现在：2026-12-03');
    expect(modelText1).toContain('接上旧主对话');

    // Visible user item MUST strip bare <persona-context> while keeping attributed handoff chip for Persona app
    const itemsPage = await node.peer!.call<{ items: Array<{ role: string; kind: string; text?: string; client_msg_id?: string }> }>(
      'session.items',
      { session_id: started.session.session_id },
    );
    const userItems = itemsPage.items.filter((i) => i.role === 'user');
    expect(userItems).toHaveLength(2);
    expect(userItems[0]!.text).toBe(handoff);
    expect(userItems[0]!.text).not.toContain('- 现在：2026-12-03');
    expect(userItems[0]!.text).not.toContain('extra bare');
    expect(userItems[1]!.text).toBe('Second follow-up');

    await inst.stop!();

    // 3. Unmapped harness kind logs explicit unknown_engine warning in start()
    const fkWarn = createRealisticFakeKernel();
    const cfgUnknown = personaRuntimeModule.config!.resolve(
      { socketPath: node.socketPath, agent: 'assistant' },
      resolveCtx('acp'),
    );
    expect(cfgUnknown.personaAgent).toBeUndefined();
    const instWarn = await personaRuntimeModule.setup(fkWarn.kernel, cfgUnknown);
    await instWarn.start!();
    expect(fkWarn.logs.some((l) => l.level === 'warn' && l.msg.includes('unknown_engine'))).toBe(true);
    await instWarn.stop!();
  });
});
