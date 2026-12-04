import { join } from 'node:path';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import type {
  HarnessAdapter,
  HarnessCaps,
  HarnessEvent,
  HarnessOpenArgs,
  HarnessSession,
  InputRecord,
  KernelContext,
  ModuleManifest,
  Origin,
  RunSpec,
} from '@agents-io/protocol';
import { resolveConfig } from '../src/config.js';
import { coreRegistries } from '../src/core.js';
import { Gateway } from '../src/gateway.js';
import { HarnessRegistry } from '../src/index.js';
import { ModuleRegistry } from '../src/modules.js';
import { cleanups, tmp, until } from './helpers.js';

const CAPS: HarnessCaps = {
  steer: 'none',
  interrupt: true,
  approvals: true,
  questions: true,
  tokenDeltas: true,
  cancelQueued: false,
  injectWithoutTurn: false,
  resume: true,
  switchModelMidSession: true,
  switchProfileMidSession: false,
};

interface RecordedOpen {
  args: HarnessOpenArgs;
  pid: number;
  turns: Array<{ turnId: string; run?: RunSpec; text: string }>;
  closed: boolean;
  crash?: () => void;
}

function makePidHarness(opts: { sessionEnv?: 'open' | 'own-process'; id?: string; holdTurn?: boolean } = {}) {
  let nextPid = 700_000;
  const opens: RecordedOpen[] = [];
  const ownProcesses: Array<{ env: Record<string, string>; cwd?: string; disposed: boolean }> = [];

  const makeAdapter = (ownedRec?: { env: Record<string, string>; cwd?: string; disposed: boolean }): HarnessAdapter => ({
    id: opts.id ?? 'pid-harness',
    sessionEnv: opts.sessionEnv ?? 'open',
    async probe() {
      return { version: '1.0.0', caps: CAPS };
    },
    ...(opts.sessionEnv === 'own-process' && !ownedRec
      ? {
          ownProcess(o: { env: Record<string, string>; cwd?: string }) {
            const rec = { env: o.env, ...(o.cwd !== undefined ? { cwd: o.cwd } : {}), disposed: false };
            ownProcesses.push(rec);
            return makeAdapter(rec);
          },
        }
      : {}),
    ...(ownedRec
      ? {
          async dispose() {
            ownedRec.disposed = true;
          },
        }
      : {}),
    async open(args: HarnessOpenArgs): Promise<HarnessSession> {
      if (opts.sessionEnv === 'own-process' && args.env && Object.keys(args.env).length > 0) {
        throw new Error('per-session env is not supported');
      }
      const pid = ++nextPid;
      const rec: RecordedOpen = { args, pid, turns: [], closed: false };
      opens.push(rec);

      const queue: HarnessEvent[] = [];
      let wake: (() => void) | undefined;
      let done = false;
      const push = (e: HarnessEvent) => {
        queue.push(e);
        const w = wake;
        wake = undefined;
        w?.();
      };
      rec.crash = () => {
        rec.closed = true;
        done = true;
        const w = wake;
        wake = undefined;
        w?.();
      };

      return {
        nativeId: () => `native-${pid}`,
        workerPid: () => (done ? undefined : pid),
        async startTurn(turnId: string, inputs: InputRecord[], run?: RunSpec) {
          const text = inputs
            .flatMap((i) => i.content)
            .filter((c): c is Extract<typeof c, { type: 'text' }> => c.type === 'text')
            .map((c) => c.text)
            .join('');
          rec.turns.push({ turnId, run, text });
          push({
            v: 1,
            ts: Date.now(),
            turnId,
            level: 'primary',
            audience: 'status',
            durability: 'durable',
            body: { t: 'turn.started', turnId, inputIds: inputs.map((i) => i.inputId), replyRoute: null, run },
          });
          push({
            v: 1,
            ts: Date.now(),
            turnId,
            level: 'primary',
            audience: 'status',
            durability: 'durable',
            body: { t: 'input.consumed', inputIds: inputs.map((i) => i.inputId), turnId },
          });
          if (opts.holdTurn) return;
          push({
            v: 1,
            ts: Date.now(),
            turnId,
            level: 'primary',
            audience: 'answer',
            durability: 'durable',
            body: { t: 'text.snapshot', text: `echo:${text}`, final: true },
          });
          push({
            v: 1,
            ts: Date.now(),
            turnId,
            level: 'primary',
            audience: 'status',
            durability: 'durable',
            body: { t: 'turn.completed', turnId, status: 'completed' },
          });
        },
        async steer() {
          return 'unsupported';
        },
        async interrupt() {},
        async respond() {},
        events: {
          async *[Symbol.asyncIterator]() {
            while (!done || queue.length > 0) {
              if (queue.length > 0) {
                yield queue.shift()!;
                continue;
              }
              await new Promise<void>((r) => {
                wake = r;
              });
            }
          },
        },
        async close() {
          rec.closed = true;
          done = true;
          const w = wake;
          wake = undefined;
          w?.();
        },
      };
    },
  });

  return { adapter: makeAdapter(), opens, ownProcesses };
}

function makeTestModule() {
  let ctxRef: KernelContext | undefined;
  const manifest: ModuleManifest<Record<string, never>> = {
    id: 'test-runtime',
    kind: 'feature',
    needs: ['kernel:lanes', 'kernel:events', 'kernel:records', 'kernel:agents'],
    mcpTools: [
      { name: 'rt_tools_list', description: 'List runtime tools', input: Type.Object({}), readOnly: true, needsTurn: false },
      { name: 'rt_tool_call', description: 'Call runtime tool', input: Type.Object({}), readOnly: false, needsTurn: true },
    ],
    config: {
      section: 'testRuntime',
      schema: {},
      defaultEnabled: true,
      resolve: () => ({}),
    },
    setup: (kernel) => {
      ctxRef = kernel;
      return {
        tools: {
          rt_tools_list: () => ({ ok: true }),
          rt_tool_call: () => ({ ok: true }),
        },
      };
    },
  };
  return { manifest, kernel: () => ctxRef! };
}

function peerOrigin(sk: string): Origin {
  return {
    kind: 'peer',
    principal: { id: 'external:test-runtime', labels: ['external'] },
    evidence: 'device_only',
    via: `test-runtime:${sk}`,
  };
}

async function listMcpToolNames(mcp: { url: string; token: string }): Promise<string[]> {
  const init = await fetch(mcp.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${mcp.token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }),
  });
  const sid = init.headers.get('mcp-session-id');
  const res = await fetch(mcp.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${mcp.token}`,
      ...(sid ? { 'mcp-session-id': sid } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
  });
  const text = await res.text();
  const jsonLine = text.startsWith('event:')
    ? text
        .split('\n')
        .find((l) => l.startsWith('data:'))
        ?.slice('data:'.length)
        .trim()
    : text;
  const parsed = JSON.parse(jsonLine!) as { result?: { tools?: Array<{ name: string }> } };
  return (parsed.result?.tools ?? []).map((t) => t.name);
}

describe('Kernel module lanes: adapter reuse, isolated posture, MCP narrowing, pre-existing rebuild, and ownProcess', () => {
  it('reuses one harness process and stable workerPid across multiple turns with pinned cwd, env, instructions, isolated posture, MCP narrowing, and loop-guard exemption', async () => {
    const dir = tmp('aio-reuse-');
    const mod = makeTestModule();
    const h = makePidHarness({ sessionEnv: 'open', id: 'fake-claude' });
    const registries = {
      ...coreRegistries(),
      moduleRegistry: new ModuleRegistry([mod.manifest], { origin: 'builtin' }),
      harnessRegistry: new HarnessRegistry([
        {
          kind: 'fake-claude',
          schema: Type.Object({}),
          create: () => h.adapter,
        },
      ]),
    };

    const config = {
      ...resolveConfig(
        {
          dataDir: dir,
          cwd: dir,
          harnesses: { fc: { use: 'fake-claude' } },
          defaultHarness: 'fc',
          // Intentionally set bypass profile + tools: true to verify isolatedPosture & allowedMcpTools override them!
          agents: { assistant: { harness: 'fc', profile: 'bypass', tools: true } },
          defaultAgent: 'assistant',
          policy: { owners: [], loopGuard: { mode: 'enforce', pair: { maxTurns: 3, windowMs: 60_000 } } },
        },
        { env: {}, baseDir: dir, cwd: dir, ...registries },
      ),
      socketPath: join(dir, 'run', 'aio.sock'),
    };

    const gw = await Gateway.start({ config, ...registries, listen: false, logger: () => {} });
    cleanups.push(() => gw.stop());

    const k = mod.kernel();
    const sk = 'persona-rt-inbox:sess-1';
    await k.lanes.setInstructions!(sk, 'INBOX POLICY');
    const opened = await k.lanes.open(sk, 'assistant', {
      cwd: dir,
      env: { PERSONA_SPACE: 'inbox' },
      disallowedTools: ['Read(//secret/**)'],
      allowedMcpTools: ['rt_tools_list', 'rt_tool_call'],
      isolatedPosture: true,
      loopGuardExemptPrincipals: ['external:test-runtime'],
      eager: true,
    });

    const initialPid = opened?.workerPid;
    expect(initialPid).toBeGreaterThan(0);
    expect(k.lanes.workerPid!(sk)).toBe(initialPid);
    expect(h.opens).toHaveLength(1);
    expect(h.opens[0]!.args.isolatedPosture).toBe(true);
    expect(h.opens[0]!.args.disallowedTools).toEqual(['Read(//secret/**)']);
    expect(h.opens[0]!.args.instructions).toBe('INBOX POLICY');
    expect(h.opens[0]!.args.env).toMatchObject({ PERSONA_SPACE: 'inbox' });

    // Verify host MCP token exposes ONLY allowedMcpTools (none of send_message / reply_to / ask_choice)!
    expect(h.opens[0]!.args.mcp).toBeDefined();
    const mcpTools = await listMcpToolNames(h.opens[0]!.args.mcp!);
    expect(mcpTools.sort()).toEqual(['rt_tool_call', 'rt_tools_list']);

    // Run 5 consecutive turns (> pair.maxTurns=3):
    // - must reuse the EXACT same harness process & workerPid (NO runtime_restart!)
    // - must force profile: 'restricted' even though agent.profile is 'bypass'
    // - must NOT trip loop guard thanks to exemptPrincipals
    for (let i = 1; i <= 5; i++) {
      // Calling lanes.open again with identical options (as session.send does) must NOT restart the lane!
      await k.lanes.open(sk, 'assistant', {
        env: { PERSONA_SPACE: 'inbox' },
        disallowedTools: ['Read(//secret/**)'],
        allowedMcpTools: ['rt_tools_list', 'rt_tool_call'],
        isolatedPosture: true,
        loopGuardExemptPrincipals: ['external:test-runtime'],
      });
      const res = await k.lanes.input(sk, {
        inputId: `in-${i}`,
        content: [{ type: 'text', text: `turn ${i}` }],
        origin: peerOrigin(sk),
        replyRoute: null,
      });
      expect(res).toEqual({ ok: true, disposition: 'new_turn' });
      await until(() => h.opens[0]!.turns.length === i);
      await until(() => !gw.hub.snapshot(sk).turn);
    }

    // Still the EXACT same single harness open and workerPid!
    expect(h.opens).toHaveLength(1);
    expect(h.opens[0]!.closed).toBe(false);
    expect(k.lanes.workerPid!(sk)).toBe(initialPid);
    expect(h.opens[0]!.turns.every((t) => t.run?.profile === 'restricted')).toBe(true);
    const notices = k.events(sk, 0).filter((e) => e.body.t === 'notice' && e.body.code === 'runtime_restart');
    expect(notices).toHaveLength(0);
  });

  it('rebuilds a pre-existing idle kernel lane when lanes.open applies module env, disallowedTools, and dynamic loop-guard exemption', async () => {
    const dir = tmp('aio-rebuild-');
    const mod = makeTestModule();
    const h = makePidHarness({ sessionEnv: 'open', id: 'fake-claude' });
    const registries = {
      ...coreRegistries(),
      moduleRegistry: new ModuleRegistry([mod.manifest], { origin: 'builtin' }),
      harnessRegistry: new HarnessRegistry([
        {
          kind: 'fake-claude',
          schema: Type.Object({}),
          create: () => h.adapter,
        },
      ]),
    };

    const config = {
      ...resolveConfig(
        {
          dataDir: dir,
          cwd: dir,
          harnesses: { fc: { use: 'fake-claude' } },
          defaultHarness: 'fc',
          agents: { assistant: { harness: 'fc' } },
          defaultAgent: 'assistant',
          policy: { owners: [], loopGuard: { mode: 'enforce', pair: { maxTurns: 1, windowMs: 60_000 } } },
        },
        { env: {}, baseDir: dir, cwd: dir, ...registries },
      ),
      socketPath: join(dir, 'run', 'aio.sock'),
    };

    const gw = await Gateway.start({ config, ...registries, listen: false, logger: () => {} });
    cleanups.push(() => gw.stop());

    const sk = 'persona-rt:pre-built';
    // Simulate kernel building the lane BEFORE persona-runtime calls lanes.open (e.g. adoptRunningTurns / command path).
    const preLane = gw.lane(sk, 'assistant');
    expect(preLane).toBeDefined();

    // Now the module opens the lane with env, disallowedTools, and loopGuardExemptPrincipals.
    const k = mod.kernel();
    const opened = await k.lanes.open(sk, 'assistant', {
      cwd: dir,
      env: { LATE_ENV: 'yes' },
      disallowedTools: ['Read(//blocked/**)'],
      loopGuardExemptPrincipals: ['external:test-runtime'],
      eager: true,
    });
    expect(opened?.workerPid).toBeGreaterThan(0);
    expect(h.opens).toHaveLength(1);
    expect(h.opens[0]!.args.env).toMatchObject({ LATE_ENV: 'yes' });
    expect(h.opens[0]!.args.disallowedTools).toEqual(['Read(//blocked/**)']);

    // Run 3 turns (> maxTurns: 1) to confirm loop-guard exemption is active on the rebuilt lane!
    for (let i = 1; i <= 3; i++) {
      const res = await k.lanes.input(sk, {
        inputId: `late-${i}`,
        content: [{ type: 'text', text: `hello ${i}` }],
        origin: peerOrigin(sk),
        replyRoute: null,
      });
      expect(res).toEqual({ ok: true, disposition: 'new_turn' });
      await until(() => h.opens[0]!.turns.length === i);
      await until(() => !gw.hub.snapshot(sk).turn);
    }
  });

  it('routes sessionEnv through ownProcess for own-process harnesses (Codex), reuses the child across turns, and disposes it on lane close', async () => {
    const dir = tmp('aio-ownproc-');
    const mod = makeTestModule();
    const h = makePidHarness({ sessionEnv: 'own-process', id: 'fake-codex' });
    const registries = {
      ...coreRegistries(),
      moduleRegistry: new ModuleRegistry([mod.manifest], { origin: 'builtin' }),
      harnessRegistry: new HarnessRegistry([
        {
          kind: 'fake-codex',
          schema: Type.Object({}),
          create: () => h.adapter,
        },
      ]),
    };

    const config = {
      ...resolveConfig(
        {
          dataDir: dir,
          cwd: dir,
          harnesses: { cx: { use: 'fake-codex' } },
          defaultHarness: 'cx',
          agents: { assistant: { harness: 'cx' } },
          defaultAgent: 'assistant',
          policy: { owners: [] },
        },
        { env: {}, baseDir: dir, cwd: dir, ...registries },
      ),
      socketPath: join(dir, 'run', 'aio.sock'),
    };

    const gw = await Gateway.start({ config, ...registries, listen: false, logger: () => {} });
    cleanups.push(() => gw.stop());

    const k = mod.kernel();
    const sk = 'persona-rt-inbox:cx-1';
    const opened = await k.lanes.open(sk, 'assistant', {
      cwd: dir,
      env: { CODEX_GATE: '1' },
      isolatedPosture: true,
      loopGuardExemptPrincipals: ['external:test-runtime'],
      eager: true,
    });
    const pid = opened?.workerPid;
    expect(pid).toBeGreaterThan(0);
    expect(h.ownProcesses).toHaveLength(1);
    expect(h.ownProcesses[0]!.env).toEqual({ CODEX_GATE: '1' });

    for (let i = 1; i <= 2; i++) {
      const res = await k.lanes.input(sk, {
        inputId: `cx-${i}`,
        content: [{ type: 'text', text: `codex turn ${i}` }],
        origin: peerOrigin(sk),
        replyRoute: null,
      });
      expect(res).toEqual({ ok: true, disposition: 'new_turn' });
      await until(() => h.opens[0]!.turns.length === i);
      await until(() => !gw.hub.snapshot(sk).turn);
    }

    expect(h.ownProcesses).toHaveLength(1);
    expect(h.opens).toHaveLength(1);
    expect(k.lanes.workerPid!(sk)).toBe(pid);

    await k.lanes.close!(sk, 'done');
    expect(h.ownProcesses[0]!.disposed).toBe(true);
  });

  it('refuses lazy harness respawn on isolatedPosture lanes when the attested worker crashes with queued input', async () => {
    const dir = tmp('aio-crash-iso-');
    const mod = makeTestModule();
    const h = makePidHarness({ sessionEnv: 'open', id: 'fake-claude', holdTurn: true });
    const registries = {
      ...coreRegistries(),
      moduleRegistry: new ModuleRegistry([mod.manifest], { origin: 'builtin' }),
      harnessRegistry: new HarnessRegistry([
        {
          kind: 'fake-claude',
          schema: Type.Object({}),
          create: () => h.adapter,
        },
      ]),
    };
    const config = {
      ...resolveConfig(
        {
          dataDir: dir,
          cwd: dir,
          harnesses: { fc: { use: 'fake-claude' } },
          defaultHarness: 'fc',
          agents: { assistant: { harness: 'fc' } },
          defaultAgent: 'assistant',
          policy: { owners: [] },
        },
        { env: {}, baseDir: dir, cwd: dir, ...registries },
      ),
      socketPath: join(dir, 'run', 'aio.sock'),
    };
    const gw = await Gateway.start({ config, ...registries, listen: false, logger: () => {} });
    cleanups.push(() => gw.stop());

    const k = mod.kernel();
    const sk = 'persona-rt-inbox:crash-1';
    const opened = await k.lanes.open(sk, 'assistant', {
      cwd: dir,
      isolatedPosture: true,
      loopGuardExemptPrincipals: ['external:test-runtime'],
      eager: true,
    });
    expect(opened?.workerPid).toBeGreaterThan(0);
    expect(h.opens).toHaveLength(1);

    // Start turn 1 (held open) and queue turn 2 behind it.
    expect(
      await k.lanes.input(sk, { inputId: 'iso-1', content: [{ type: 'text', text: 'first' }], origin: peerOrigin(sk), replyRoute: null }),
    ).toEqual({ ok: true, disposition: 'new_turn' });
    await until(() => h.opens[0]!.turns.length === 1);
    expect(
      await k.lanes.input(sk, { inputId: 'iso-2', content: [{ type: 'text', text: 'queued untrusted' }], origin: peerOrigin(sk), replyRoute: null }),
    ).toEqual({ ok: true, disposition: 'queued' });

    // Crash the attested worker mid-turn!
    h.opens[0]!.crash!();

    // The lane MUST reject queued 'iso-2' with worker_replaced instead of lazily spawning an unattested second worker!
    const rejected = await until(() =>
      k.events(sk, 0).find((e) => e.body.t === 'input.rejected' && e.body.inputIds.includes('iso-2')),
    );
    expect(rejected.body.t === 'input.rejected' && rejected.body.reason).toMatch(/worker_replaced/);
    expect(h.opens).toHaveLength(1);
  });
});
