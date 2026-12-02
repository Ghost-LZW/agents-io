import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ClientCommand, Decision, KernelContext, KernelSubscription, Origin, SessionEvent } from '@agents-io/protocol';
import {
  Peer,
  PERSONA_RUNTIME_PRINCIPAL_ID,
  RpcError,
  clampInboxMode,
  createAgentsIoPersonaRuntime,
  defaultSocketPath,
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
  resolveInteraction: (ix: InteractionPayload) => InteractionResolution | Promise<InteractionResolution>;
  last(event: string): Record<string, unknown> | undefined;
  all(event: string): Array<Record<string, unknown>>;
  setHub(connected: boolean): void;
  close(): Promise<void>;
}

async function startFakeNode(opts: { features?: string[]; tools?: HubTool[]; hub?: boolean } = {}): Promise<FakeNode> {
  const dir = mkdtempSync('/tmp/aio-prt-');
  const socketPath = join(dir, 'runtime.sock');
  let markReady!: () => void;
  const ready = new Promise<void>((r) => {
    markReady = r;
  });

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

describe('PersonaRuntime with caps.assistant', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it('declares caps.assistant, handles session.start/send/interrupt, streaming items, mcp.tools{assistant:true}, phone-first cards, and assistantPid', async () => {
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

    // 3. Watch the session and send an assistant message with hidden <persona-context> and client_msg_id.
    await node.peer!.call('session.watch', { session_id: 'asst-1' });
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

    // Visible chat items carry user text + client_msg_id, NOT <persona-context>.
    const page1 = await node.peer!.call<{ items: Array<{ role: string; text?: string; client_msg_id?: string }> }>('session.items', {
      session_id: 'asst-1',
    });
    expect(page1.items).toHaveLength(1);
    expect(page1.items[0]).toMatchObject({ role: 'user', text: 'Check the build', client_msg_id: 'cmsg-1' });
    expect(page1.items[0]!.text).not.toContain('Live snapshot');

    // 4. Streaming deltas, tool items, and final snapshot push over session.delta / session.items.
    const sk = driver.getSession('asst-1')!.sessionKey;
    const mkEv = (seq: number, body: SessionEvent['body']): SessionEvent => ({
      v: 1,
      sessionKey: sk,
      generation: 1,
      seq,
      ts: Date.now(),
      body,
    });

    driver.handleSessionEvent(sk, mkEv(1, { t: 'turn.started', turnId: 't1', inputIds: ['in1'], run: { harness: 'claude', profile: 'default' } }));
    driver.handleSessionEvent(sk, mkEv(2, { t: 'text.delta', turnId: 't1', delta: 'Working on ' }));
    driver.handleSessionEvent(sk, mkEv(3, { t: 'item.started', turnId: 't1', item: { itemId: 'cmd1', type: 'command', title: 'pnpm test', status: 'running', inputSummary: 'pnpm test' } }));
    driver.handleSessionEvent(sk, mkEv(4, { t: 'item.completed', turnId: 't1', item: { itemId: 'cmd1', type: 'command', title: 'pnpm test', status: 'completed', result: { ok: true, preview: 'all green' } } }));
    driver.handleSessionEvent(sk, mkEv(5, { t: 'text.snapshot', turnId: 't1', text: 'Build is green.' }));
    driver.handleSessionEvent(sk, mkEv(6, { t: 'turn.completed', turnId: 't1', status: 'completed' }));

    await until(() => node.all('session.delta').some((d) => d.text === ''));
    const deltas = node.all('session.delta').map((d) => d.text);
    expect(deltas).toContain('Working on ');
    expect(deltas.at(-1)).toBe('');

    const fullPage = await node.peer!.call<{ items: Array<{ kind: string; tool_name?: string; text?: string }>; to_seq: number }>('session.items', {
      session_id: 'asst-1',
    });
    expect(fullPage.items.map((i) => i.kind)).toEqual(['text', 'tool_use', 'tool_result', 'text']);
    expect(fullPage.items[1]!.tool_name).toBe('Bash');
    expect(fullPage.items[3]!.text).toBe('Build is green.');

    // 5. Phone-first card: assistant session sends permission card to phone even if local UI is open, and maps resolution to Decision.
    node.resolveInteraction = () => ({ allow: true, always: true });
    driver.handleSessionEvent(
      sk,
      mkEv(7, {
        t: 'request.opened',
        turnId: 't2',
        requestId: 'req-1',
        kind: 'approval',
        title: 'Run deploy script',
        inputPreview: 'deploy.sh',
      }),
    );
    await until(() => resolvedDecisions.length === 1);
    expect(node.asked).toHaveLength(1);
    expect(node.asked[0]).toMatchObject({ kind: 'permission', session_id: 'asst-1', tool_name: 'Run deploy script' });
    expect(resolvedDecisions[0]).toEqual({
      sessionKey: sk,
      requestId: 'req-1',
      decision: { kind: 'allow_session' },
    });

    // 6. Interrupt cancels open phone card (interaction.cancel) and settles the turn.
    let holdCard!: (r: InteractionResolution) => void;
    node.resolveInteraction = () => new Promise<InteractionResolution>((r) => {
      holdCard = r;
    });
    driver.handleSessionEvent(
      sk,
      mkEv(8, {
        t: 'request.opened',
        turnId: 't3',
        requestId: 'req-2',
        kind: 'approval',
        title: 'Wait forever',
      }),
    );
    await until(() => node.asked.length === 2);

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

    // First send marks session busy; second send while busy returns { queued: true }.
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

    // Emit a large tool output (> 4KB) while unwatched, then watch with since_seq=1 -> backfills clipped item, session.item returns full text.
    const bigOutput = 'A'.repeat(6000);
    driver.handleSessionEvent(sk, {
      v: 1,
      sessionKey: sk,
      generation: 1,
      seq: 1,
      ts: Date.now(),
      body: { t: 'item.completed', turnId: 't1', item: { itemId: 'big1', type: 'command', title: 'cat', status: 'completed', result: { ok: true, preview: bigOutput } } },
    });

    await node.peer!.call('session.watch', { session_id: 'asst-2', since_seq: 1 });
    const backfill = await until(() => node.last('session.items'));
    const backItems = backfill.items as Array<{ id: string; kind: string; text: string; full_size?: number }>;
    const toolRes = backItems.find((i) => i.kind === 'tool_result')!;
    expect(toolRes.full_size).toBe(6000);
    expect(toolRes.text.length).toBeLessThan(6000);

    // Verify backward pagination uses has_more (no more_before, no from_seq) and inclusive from_seq+through_seq sets more:false.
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

    // Question card -> translates answers back to Decision { kind: 'answer' }.
    node.resolveInteraction = () => ({ answers: { 'Pick env': 'prod, staging' } });
    driver.handleSessionEvent(sk, {
      v: 1,
      sessionKey: sk,
      generation: 1,
      seq: 2,
      ts: Date.now(),
      body: {
        t: 'request.opened',
        turnId: 't1',
        requestId: 'q-req',
        kind: 'question',
        title: 'Choose target',
        questions: [{ id: 'env', text: 'Pick env', multiSelect: true, options: [{ label: 'prod' }, { label: 'staging' }] }],
      },
    });
    await until(() => resolved.length === 1);
    expect(resolved[0]).toEqual({
      requestId: 'q-req',
      decision: { kind: 'answer', answers: { env: ['prod', 'staging'] } },
    });

    // Phone dismiss -> invokes local fallbackResolve.
    node.resolveInteraction = () => ({ dismiss: true });
    driver.handleSessionEvent(sk, {
      v: 1,
      sessionKey: sk,
      generation: 1,
      seq: 3,
      ts: Date.now(),
      body: { t: 'request.opened', turnId: 't1', requestId: 'd-req', kind: 'tool_approval', title: 'Confirm local' },
    });
    await until(() => resolved.length === 2);
    expect(fallbackCalls).toBe(1);
    expect(resolved[1]).toEqual({ requestId: 'd-req', decision: { kind: 'allow_once' } });
  });

  it('personaRuntimeModule satisfies ModuleManifest, subscribes to kernel events, streams replies, and resolves phone cards', async () => {
    expect(personaRuntimeModule.id).toBe('persona-runtime');
    expect(personaRuntimeModule.kind).toBe('feature');
    expect(personaRuntimeModule.config?.section).toBe('personaRuntime');
    expect(personaRuntimeModule.config?.defaultEnabled).toBe(false);
    expect(personaRuntimeModule.features).toEqual(['persona.runtime']);
    expect(typeof personaRuntimeModule.setup).toBe('function');

    const node = await startFakeNode();
    cleanups.push(() => node.close());

    const openedLanes: Array<{ sessionKey: string; agent?: string; opts?: { cwd?: string } }> = [];
    const commands: Array<{ cmd: ClientCommand; origin: Origin }> = [];
    const subscribers = new Map<string, { push: (ev: SessionEvent) => void; closed: boolean }>();

    const makeSub = (sessionKey: string): KernelSubscription => {
      const queue: SessionEvent[] = [];
      let wake: (() => void) | undefined;
      const ctrl = {
        closed: false,
        push(ev: SessionEvent) {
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
    };

    const fakeKernel = {
      id: 'persona-runtime',
      log: () => {},
      events: () => [],
      head: () => 0,
      subscribe: (sessionKey: string) => makeSub(sessionKey),
      lanes: {
        has: (sk: string) => openedLanes.some((l) => l.sessionKey === sk),
        open: async (sessionKey: string, agent?: string, opts?: { cwd?: string }) => {
          openedLanes.push({ sessionKey, agent, opts });
        },
        command: async (cmd: ClientCommand, origin: Origin) => {
          commands.push({ cmd, origin });
          return { ok: true as const, value: {} };
        },
        input: async () => ({ ok: true as const, disposition: 'new_turn' as const }),
      },
      records: { get: () => undefined, set: () => {} },
      blobs: { put: async () => 'sha256:test' },
      runConfig: { get: () => ({ harness: 'h', kind: 'k', plan: false, ownerProfileSwitch: false, overridden: false }), set: () => {}, presets: () => [], offering: () => [] },
    } as unknown as KernelContext;

    const cfg = personaRuntimeModule.config!.resolve(
      { socketPath: node.socketPath, agent: 'brain' },
      { substitute: (s) => s, path: (p) => p, valueAt: () => undefined, fail: (m) => { throw new Error(m); }, harnesses: [] } as never,
    );

    const inst = await personaRuntimeModule.setup(fakeKernel, cfg);
    // Setup must not connect before start().
    expect(inst.features?.()).toEqual([]);
    expect(inst.hooks?.resolver?.({ sessionKey: 'persona-rt:s1' } as never)).toEqual({
      kind: 'human',
      principals: [PERSONA_RUNTIME_PRINCIPAL_ID],
      routes: [],
    });
    expect(inst.hooks?.resolver?.({ sessionKey: 'other:s1' } as never)).toBeUndefined();

    await inst.start!();
    cleanups.push(async () => {
      await inst.stop?.();
    });
    await node.ready;
    expect(inst.features?.()).toEqual(['persona.runtime']);

    await node.peer!.call('session.start', {
      session_id: 'mod-1',
      cwd: '/tmp/assistant',
      assistant: true,
    });
    expect(openedLanes).toEqual([{ sessionKey: 'persona-rt:mod-1', agent: 'brain', opts: { cwd: '/tmp/assistant' } }]);
    const sub = subscribers.get('persona-rt:mod-1')!;
    expect(sub).toBeDefined();

    await node.peer!.call('session.watch', { session_id: 'mod-1' });
    await node.peer!.call('session.send', { session_id: 'mod-1', text: 'Run deploy' });

    // Emit streaming delta + request.opened + final text + turn.completed from kernel subscription.
    node.resolveInteraction = () => ({ allow: true });
    sub.push({ v: 1, sessionKey: 'persona-rt:mod-1', generation: 1, seq: 1, ts: Date.now(), body: { t: 'turn.started', turnId: 't1', inputIds: ['i1'] } } as SessionEvent);
    sub.push({ v: 1, sessionKey: 'persona-rt:mod-1', generation: 1, seq: 2, ts: Date.now(), body: { t: 'text.delta', turnId: 't1', delta: 'Deploying...' } } as SessionEvent);
    sub.push({
      v: 1,
      sessionKey: 'persona-rt:mod-1',
      generation: 1,
      seq: 3,
      ts: Date.now(),
      body: {
        t: 'request.opened',
        requestId: 'req-mod-1',
        kind: 'tool_approval',
        title: 'Run deploy script',
        risk: { writes: true },
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      },
    } as SessionEvent);

    await until(() => commands.some((c) => c.cmd.type === 'resolve' && c.cmd.requestId === 'req-mod-1'));
    const resCmd = commands.find((c) => c.cmd.type === 'resolve')!;
    expect(resCmd.cmd).toEqual({
      type: 'resolve',
      sessionKey: 'persona-rt:mod-1',
      requestId: 'req-mod-1',
      decision: { kind: 'allow_once' },
    });
    expect(resCmd.origin.kind).toBe('peer');
    expect(resCmd.origin.principal?.id).toBe(PERSONA_RUNTIME_PRINCIPAL_ID);

    sub.push({ v: 1, sessionKey: 'persona-rt:mod-1', generation: 1, seq: 4, ts: Date.now(), body: { t: 'text.snapshot', turnId: 't1', text: 'Deployed.', final: true } } as SessionEvent);
    sub.push({ v: 1, sessionKey: 'persona-rt:mod-1', generation: 1, seq: 5, ts: Date.now(), body: { t: 'turn.completed', turnId: 't1', status: 'completed' } } as SessionEvent);

    await until(() =>
      node.all('session.items').some((p) => (p.items as Array<{ text?: string }>).some((i) => i.text === 'Deployed.')),
    );
    await until(() => {
      const s = node.last('runtime.sessions')?.sessions as Array<{ session_id: string; status: string }> | undefined;
      return s?.find((x) => x.session_id === 'mod-1')?.status === 'done';
    });

    await inst.stop!();
    expect(sub.closed).toBe(true);
  });

  it('handles real interrupt settling, input refusals, restart recovery, mode/memory_dir/images/MCP tools, shell gate, supervision policy, ask retry, and socket env', async () => {
    // 1. defaultSocketPath honors PERSONA_RUNTIME_SOCKET > PERSONA_HOME > ~/.persona.
    expect(defaultSocketPath({ PERSONA_RUNTIME_SOCKET: '/custom/r.sock', PERSONA_HOME: '/ignored' })).toBe('/custom/r.sock');
    expect(defaultSocketPath({ PERSONA_HOME: '/srv/persona' })).toBe('/srv/persona/runtime.sock');
    expect(defaultSocketPath({})).toMatch(/\.persona\/runtime\.sock$/);

    // 2. Helper unit checks: matchShellGateTool & isInsideDir & pageItems.
    const gateTools: HubTool[] = [
      { name: 'lark_send', description: 'Send via Lark', shell: { command: 'lark-cli', path: '/opt/skills/lark.sh' } },
    ];
    expect(matchShellGateTool('lark-cli send hi', gateTools)?.tool.name).toBe('lark_send');
    expect(matchShellGateTool('bash /opt/skills/lark.sh --help', gateTools)?.tool.name).toBe('lark_send');
    expect(matchShellGateTool('git status', gateTools)).toBeUndefined();
    expect(isInsideDir('/tmp/mem/notes.md', '/tmp/mem', '/tmp/work')).toBe(true);
    expect(isInsideDir('../etc/passwd', '/tmp/mem', '/tmp/mem')).toBe(false);
    expect(pageItems([], { from_seq: 1, through_seq: 5 }, { history: 'h', toSeq: 0 }).more).toBe(false);

    // 3. Full personaRuntimeModule test with persistent records, events log, blobs, runConfig, setInstructions, and MCP tools.
    const node = await startFakeNode({
      tools: [
        { name: 'ask_user', description: 'Ask user on phone' },
        { name: 'lark_send', description: 'Gated Lark send', shell: { command: 'lark-cli' } },
      ],
    });
    cleanups.push(() => node.close());

    const records = new Map<string, string>();
    const eventLogs = new Map<string, SessionEvent[]>();
    const blobs: Array<{ mime: string; size: number }> = [];
    const runConfigs: Array<{ sessionKey: string; o: unknown }> = [];
    const instructionsMap = new Map<string, string | null>();
    const subscribers = new Map<string, { push: (ev: SessionEvent) => void; closed: boolean }>();
    let nextInputResult: { ok: true; disposition?: 'new_turn' | 'queued' | 'observe_only' } | { ok: false; reason: string } = { ok: true, disposition: 'new_turn' };
    let lastInputBlocks: unknown[] = [];

    const makeKernel = (): KernelContext =>
      ({
        id: 'persona-runtime',
        log: () => {},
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
        lanes: {
          has: () => true,
          open: async () => {},
          setInstructions: async (sk: string, instr: string | null) => {
            instructionsMap.set(sk, instr);
          },
          command: async (cmd: ClientCommand) => {
            if (cmd.type === 'interrupt') {
              // Emit turn.interrupted asynchronously so interrupt() must actually wait for it!
              setTimeout(() => {
                subscribers.get(cmd.sessionKey)?.push({
                  v: 1,
                  sessionKey: cmd.sessionKey,
                  generation: 1,
                  seq: (eventLogs.get(cmd.sessionKey)?.length ?? 0) + 1,
                  ts: Date.now(),
                  body: { t: 'turn.interrupted', turnId: 't-int', reason: 'user' },
                } as SessionEvent);
              }, 15);
              return { ok: true as const, value: {} };
            }
            return { ok: true as const, value: {} };
          },
          input: async (sk: string, input: { content: unknown[]; channelContext?: Record<string, unknown> }) => {
            lastInputBlocks = input.content;
            if (nextInputResult.ok && nextInputResult.disposition !== 'observe_only') {
              const log = eventLogs.get(sk) ?? [];
              log.push({
                v: 1,
                sessionKey: sk,
                generation: 1,
                seq: log.length + 1,
                ts: Date.now(),
                body: { t: 'input.admitted', inputId: 'in-1', disposition: nextInputResult.disposition ?? 'new_turn', input },
              } as unknown as SessionEvent);
              eventLogs.set(sk, log);
            }
            return nextInputResult;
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
            runConfigs.push({ sessionKey, o });
          },
          presets: () => [],
          offering: () => [],
        },
      }) as unknown as KernelContext;

    const cfg = personaRuntimeModule.config!.resolve(
      { socketPath: node.socketPath },
      { substitute: (s) => s, path: (p) => p, valueAt: () => undefined, fail: (m) => { throw new Error(m); }, harnesses: [] } as never,
    );

    const inst = await personaRuntimeModule.setup(makeKernel(), cfg);
    await inst.start!();
    cleanups.push(async () => {
      await inst.stop?.();
    });
    await node.ready;

    // Declares caps.supervision_policy when kernel supports setInstructions.
    expect((node.hello?.caps as Record<string, boolean>)?.supervision_policy).toBe(true);
    await until(() => inst.offeredTools?.().length === 2);

    // Start session with plan mode, memory_dir, and supervision_instructions.
    await node.peer!.call('session.start', {
      session_id: 'sup-1',
      cwd: '/tmp/work',
      assistant: true,
      mode: 'plan',
      memory_dir: '/tmp/mem',
      supervision_instructions: 'Always verify tests.',
    });
    expect(instructionsMap.get('persona-rt:sup-1')).toBe('Always verify tests.');
    expect(runConfigs.some((r) => r.sessionKey === 'persona-rt:sup-1' && (r.o as { mode?: string }).mode === 'plan')).toBe(true);

    // Resolver checks: shell gate blocked, plan mode blocks writes, memory_dir auto-allowed outside plan mode.
    expect(
      inst.hooks?.resolver?.(
        { sessionKey: 'persona-rt:sup-1' } as never,
        { requestId: 'r1', kind: 'tool_approval', title: 'Bash', inputPreview: 'lark-cli send hi', risk: {}, allowedDecisions: [], allowAlways: false, defaultDeny: true } as never,
      ),
    ).toMatchObject({ kind: 'auto', decision: { kind: 'deny' } });
    expect(
      inst.hooks?.resolver?.(
        { sessionKey: 'persona-rt:sup-1' } as never,
        { requestId: 'r2', kind: 'file_change', title: 'Edit', inputPreview: '/tmp/work/a.ts', risk: { writes: true }, allowedDecisions: [], allowAlways: false, defaultDeny: true } as never,
      ),
    ).toMatchObject({ kind: 'auto', decision: { kind: 'deny' } });

    // Switch to default mode and send an image + text!
    const pngBase64 = Buffer.from('fake-png-bytes').toString('base64');
    await node.peer!.call('session.send', {
      session_id: 'sup-1',
      text: 'Look at this',
      images: [{ mime: 'image/png', data: pngBase64 }],
      mode: 'default',
    });
    expect(blobs).toEqual([{ mime: 'image/png', size: 14 }]);
    expect(lastInputBlocks.some((b) => (b as { type?: string; ref?: string }).type === 'image' && (b as { ref?: string }).ref === 'sha256:img-1')).toBe(true);

    // Now outside plan mode, memory_dir edits are auto-allowed.
    expect(
      inst.hooks?.resolver?.(
        { sessionKey: 'persona-rt:sup-1' } as never,
        { requestId: 'r3', kind: 'file_change', title: 'Edit', inputPreview: '/tmp/mem/todo.md', risk: { writes: true }, allowedDecisions: [], allowAlways: false, defaultDeny: true } as never,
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

    // Real interrupt waits for turn.interrupted before returning settled: true!
    const intRes = await node.peer!.call<{ ok: boolean; settled?: boolean }>('session.interrupt', { session_id: 'sup-1' });
    expect(intRes).toEqual({ ok: true, settled: true });

    // Clearing supervision_instructions with "" clears authoritative policy once idle.
    await node.peer!.call('session.send', {
      session_id: 'sup-1',
      text: 'Now idle',
      supervision_instructions: '',
    });
    expect(instructionsMap.get('persona-rt:sup-1')).toBeNull();
    subscribers.get('persona-rt:sup-1')!.push({
      v: 1,
      sessionKey: 'persona-rt:sup-1',
      generation: 1,
      seq: (eventLogs.get('persona-rt:sup-1')?.length ?? 0) + 1,
      ts: Date.now(),
      body: { t: 'text.snapshot', turnId: 't2', text: 'Persisted reply', final: true },
    } as SessionEvent);
    subscribers.get('persona-rt:sup-1')!.push({
      v: 1,
      sessionKey: 'persona-rt:sup-1',
      generation: 1,
      seq: (eventLogs.get('persona-rt:sup-1')?.length ?? 0) + 1,
      ts: Date.now(),
      body: { t: 'turn.completed', turnId: 't2', status: 'completed' },
    } as SessionEvent);

    // MCP tool call routes through runtime.callTool with assistant: true.
    const toolList = (await inst.tools!.persona_assistant_tools!({ sessionKey: 'persona-rt:sup-1', args: {} })) as { tools: Array<{ name: string }> };
    expect(toolList.tools.map((t) => t.name)).toContain('ask_user');
    await inst.tools!.persona_assistant_call!({ sessionKey: 'persona-rt:sup-1', args: { name: 'ask_user', args: { prompt: 'ok?' } } });
    expect(node.mcpCalls.some((c) => c.name === 'ask_user' && c.assistant === true)).toBe(true);

    // Refused / observe_only input returns RpcError with delivered: 'none' and does NOT stick busy.
    nextInputResult = { ok: false, reason: 'rate_limited' };
    await expect(node.peer!.call('session.send', { session_id: 'sup-1', text: 'Blocked' })).rejects.toMatchObject({
      code: 'input_refused',
      data: { delivered: 'none' },
    });
    nextInputResult = { ok: true, disposition: 'observe_only' };
    await expect(node.peer!.call('session.send', { session_id: 'sup-1', text: 'Observe only' })).rejects.toMatchObject({
      code: 'observe_only',
      data: { delivered: 'none' },
    });
    nextInputResult = { ok: true, disposition: 'new_turn' };

    // Simulate daemon restart: stop old instance, start fresh instance over the same records + eventLogs!
    const oldPeer = node.peer;
    await inst.stop!();
    node.events.length = 0;
    const inst2 = await personaRuntimeModule.setup(makeKernel(), cfg);
    await inst2.start!();
    cleanups.push(async () => {
      await inst2.stop?.();
    });
    await until(() => {
      if (!node.peer || node.peer === oldPeer || node.peer.isClosed) return false;
      const rows = node.last('runtime.sessions')?.sessions as Array<{ session_id: string }> | undefined;
      return rows?.some((r) => r.session_id === 'sup-1');
    });
    const rehydrated = await node.peer!.call<{ items: Array<{ text?: string }> }>('session.items', { session_id: 'sup-1' });
    expect(rehydrated.items.some((i) => i.text === 'Persisted reply')).toBe(true);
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

  it('declares caps.inbox_policy + caps.assistant_environment (never remote_agent), attests isolated worker, isolates inbox lane, and enforces all 3 inbox_policy rules', async () => {
    expect(clampInboxMode('auto')).toBe('default');
    expect(clampInboxMode('plan')).toBe('default');
    expect(clampInboxMode('bypassPermissions')).toBe('default');
    expect(clampInboxMode('default')).toBe('default');
    expect(
      matchesDenyReadPaths('cat /Users/demo/.persona/secrets/key.json', 'Bash', ['/Users/demo/.persona/secrets'], '/tmp/work'),
    ).toBe('/Users/demo/.persona/secrets');
    expect(
      matchesDenyReadPaths('sqlite3 /tmp/data/conversation_summaries.db-wal', 'Bash', ['conversation_summaries.db*'], '/tmp/work'),
    ).toBe('conversation_summaries.db*');
    expect(matchesDenyReadPaths('cat README.md', 'Bash', ['/Users/demo/.persona/secrets'], '/tmp/work')).toBeUndefined();

    // Note: fake node intentionally does NOT advertise `inbox_policy` in runtime.hello features!
    const node = await startFakeNode({
      features: ['assistant_pids', 'prefer_running', 'session_live'],
      tools: [
        { name: 'ask_user', description: 'Ask user on phone' },
        { name: 'phone_notify', description: 'Notify phone' },
      ],
    });
    cleanups.push(() => node.close());

    const openedLanes: Array<{ sessionKey: string; opts?: { cwd?: string; env?: Record<string, string> } }> = [];
    const instructions = new Map<string, string | null>();
    const resolvedCmds: Array<ClientCommand> = [];
    const subscribers = new Map<string, { push: (ev: SessionEvent) => void; closed: boolean }>();

    const fakeKernel = {
      id: 'persona-runtime',
      log: () => {},
      events: () => [],
      head: () => 0,
      subscribe: (sessionKey: string): KernelSubscription => {
        const queue: SessionEvent[] = [];
        let wake: (() => void) | undefined;
        const ctrl = {
          closed: false,
          push(ev: SessionEvent) {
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
      lanes: {
        has: () => true,
        open: async (sessionKey: string, _agent?: string, opts?: { cwd?: string; env?: Record<string, string> }) => {
          openedLanes.push({ sessionKey, opts });
        },
        setInstructions: async (sessionKey: string, instr: string | null) => {
          instructions.set(sessionKey, instr);
        },
        command: async (cmd: ClientCommand) => {
          resolvedCmds.push(cmd);
          return { ok: true as const, value: {} };
        },
        input: async () => ({ ok: true as const, disposition: 'new_turn' as const }),
      },
      records: { get: () => undefined, set: () => {} },
      blobs: { put: async () => 'sha256:x' },
      runConfig: {
        get: () => ({ harness: 'h', kind: 'k', plan: true, ownerProfileSwitch: true, overridden: false }),
        set: () => {},
        presets: () => [],
        offering: () => [],
      },
    } as unknown as KernelContext;

    const cfg = personaRuntimeModule.config!.resolve(
      { socketPath: node.socketPath },
      { substitute: (s) => s, path: (p) => p, valueAt: () => undefined, fail: (m) => { throw new Error(m); }, harnesses: [] } as never,
    );
    const inst = await personaRuntimeModule.setup(fakeKernel, cfg);
    await inst.start!();
    cleanups.push(async () => {
      await inst.stop?.();
    });
    await node.ready;

    // 1. Capabilities in runtime.hello: assistant + inbox_policy + assistant_environment, NEVER remote_agent.
    const caps = node.hello?.caps as Record<string, boolean>;
    expect(caps.assistant).toBe(true);
    expect(caps.inbox_policy).toBe(true);
    expect(caps.assistant_environment).toBe(true);
    expect(caps.modes).toBe(true);
    expect(caps.remote_agent).toBeUndefined();
    await until(() => inst.offeredTools?.().length === 2);

    // 2. Start an origin:inbox session with auto/plan mode -> clamped to default, isolated lane persona-rt-inbox:<id>, attested BEFORE lane open!
    const policy = {
      deny_read_paths: ['/Users/demo/.persona/secrets', 'conversation_summaries.db*'],
      forbid_elicitation: true,
      force_command_ask: true,
    };
    const started = await node.peer!.call<{ session: { session_id: string; permission_mode?: string } }>('session.start', {
      session_id: 'inbox-1',
      cwd: '/tmp/inbox-work',
      assistant: true,
      mode: 'plan',
      origin: 'inbox',
      origin_token: 'tok-start-1',
      inbox_policy: policy,
      env: { PERSONA_SPACE: 'inbox', PATH: '/tmp/assistant-bin:/usr/bin' },
    });
    expect(started.session.permission_mode).toBe('default');

    // Dedicated descendant worker PID attested via session.attest_origin!
    expect(node.attestCalls).toHaveLength(1);
    const att1 = node.attestCalls[0]!;
    expect(att1.session_id).toBe('inbox-1');
    expect(att1.origin).toBe('inbox');
    expect(att1.origin_token).toBe('tok-start-1');
    expect(typeof att1.worker_pid).toBe('number');
    expect(att1.worker_pid).toBeGreaterThan(0);
    expect(att1.worker_pid).not.toBe(process.pid);

    // Isolated lane key `persona-rt-inbox:inbox-1` (distinct from main chat `persona-rt:*`) with in-memory env + authoritative policy instructions!
    expect(openedLanes[0]).toEqual({
      sessionKey: 'persona-rt-inbox:inbox-1',
      opts: { cwd: '/tmp/inbox-work', env: { PERSONA_SPACE: 'inbox', PATH: '/tmp/assistant-bin:/usr/bin' } },
    });
    expect(instructions.get('persona-rt-inbox:inbox-1')).toContain('deny_read_paths');

    // 3. session.modes with auto/plan clamps back to default!
    const modeRes = await node.peer!.call<{ ok: boolean; permission_mode?: string }>('session.modes', {
      session_id: 'inbox-1',
      permission_mode: 'auto',
      origin: 'inbox',
      origin_token: 'tok-mode-1',
      inbox_policy: policy,
    });
    expect(modeRes.permission_mode).toBe('default');
    expect(node.attestCalls).toHaveLength(2);

    // 4. Enforce all 3 inbox_policy rules in hooks.resolver & MCP tools:
    // (a) deny_read_paths -> hard auto-deny.
    expect(
      inst.hooks?.resolver?.(
        { sessionKey: 'persona-rt-inbox:inbox-1' } as never,
        { requestId: 'r-deny', kind: 'tool_approval', title: 'Read', inputPreview: '/Users/demo/.persona/secrets/token', risk: {}, allowedDecisions: [], allowAlways: false, defaultDeny: true } as never,
      ),
    ).toMatchObject({ kind: 'auto', decision: { kind: 'deny' } });
    // (b) forbid_elicitation -> hard auto-deny on question/elicitation, hidden in MCP tools, rejected on MCP call, never sent to phone!
    expect(
      inst.hooks?.resolver?.(
        { sessionKey: 'persona-rt-inbox:inbox-1' } as never,
        { requestId: 'r-q', kind: 'question', title: 'Need input', risk: {}, allowedDecisions: [], allowAlways: false, defaultDeny: true } as never,
      ),
    ).toMatchObject({ kind: 'auto', decision: { kind: 'deny' } });
    const visibleTools = (await inst.tools!.persona_assistant_tools!({ sessionKey: 'persona-rt-inbox:inbox-1', args: {} })) as { tools: Array<{ name: string }> };
    expect(visibleTools.tools.map((t) => t.name)).toEqual(['phone_notify']);
    await expect(
      inst.tools!.persona_assistant_call!({ sessionKey: 'persona-rt-inbox:inbox-1', args: { name: 'ask_user', args: {} } }),
    ).rejects.toThrow(/forbid_elicitation/);
    // Also verify handleRequestOpened immediately denies question events without sending a phone card!
    subscribers.get('persona-rt-inbox:inbox-1')!.push({
      v: 1,
      sessionKey: 'persona-rt-inbox:inbox-1',
      generation: 1,
      seq: 1,
      ts: Date.now(),
      body: { t: 'request.opened', requestId: 'r-elicit-live', kind: 'question', title: 'Ask?', risk: {}, allowedDecisions: ['answer', 'deny'], allowAlways: false, defaultDeny: true },
    } as SessionEvent);
    await until(() => resolvedCmds.some((c) => c.type === 'resolve' && c.requestId === 'r-elicit-live'));
    expect(node.asked).toHaveLength(0);

    // (c) force_command_ask -> every command routes to human confirmation (never auto-allowed).
    expect(
      inst.hooks?.resolver?.(
        { sessionKey: 'persona-rt-inbox:inbox-1' } as never,
        { requestId: 'r-cmd', kind: 'tool_approval', title: 'Bash', inputPreview: 'ls -la', risk: {}, allowedDecisions: [], allowAlways: false, defaultDeny: true } as never,
      ),
    ).toEqual({ kind: 'human', principals: [PERSONA_RUNTIME_PRINCIPAL_ID], routes: [] });

    // 5. session.send with restart_worker: true spawns a fresh descendant worker PID and re-attests!
    await node.peer!.call('session.send', {
      session_id: 'inbox-1',
      text: 'Summarize this external email',
      origin: 'inbox',
      origin_token: 'tok-send-2',
      inbox_policy: policy,
      restart_worker: true,
    });
    expect(node.attestCalls).toHaveLength(3);
    expect(node.attestCalls[2]!.origin_token).toBe('tok-send-2');
    expect(node.attestCalls[2]!.worker_pid).not.toBe(att1.worker_pid);

    await inst.stop!();
  });
});
