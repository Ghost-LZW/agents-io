import { isAbsolute, relative, resolve as resolvePath } from 'node:path';
import { Type, type Static, type TObject } from '@sinclair/typebox';
import type {
  BodyOf,
  ContentBlock,
  Decision,
  KernelContext,
  KernelSubscription,
  ModuleManifest,
  ModuleToolDef,
  Origin,
  TurnContext,
} from '@agents-io/protocol';
import {
  AgentsIoRuntimeDriver,
  createAgentsIoPersonaRuntime,
  type AgentsIoRuntimeBackend,
  type PersistedSessionMeta,
} from './driver.js';
import type { HubTool, PersonaRuntime, PersonaRuntimeOptions } from './runtime.js';
import { RpcError } from './wire.js';

const FEATURE = 'persona.runtime';
const SESSIONS_RECORD_KEY = 'sessions';
const DEFAULT_INTERRUPT_SETTLE_MS = 15_000;
const TOOL_LIST_NAME = 'persona_assistant_tools';
const TOOL_CALL_NAME = 'persona_assistant_call';
export const PERSONA_RUNTIME_PRINCIPAL_ID = 'external:persona-runtime';

/** The keys of the `personaRuntime` section (the daemon adds and owns `enabled`). */
const PersonaRuntimeKeys = {
  runtime: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
  launcher: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  socketPath: Type.Optional(Type.String({ minLength: 1 })),
  assistantDir: Type.Optional(Type.String({ minLength: 1 })),
  agent: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  answerFirst: Type.Optional(Type.Union([Type.Literal('auto'), Type.Literal('phone'), Type.Literal('local')])),
};

/** The `personaRuntime` section of the config file, as written. */
export type PersonaRuntimeSection = Static<TObject<typeof PersonaRuntimeKeys>> & { enabled?: boolean };

/** Resolved settings for the Persona runtime feature module. */
export type PersonaRuntimeConfig = Static<TObject<typeof PersonaRuntimeKeys>>;

const PERSONA_MCP_TOOLS: readonly ModuleToolDef[] = [
  {
    name: TOOL_LIST_NAME,
    description: 'List Persona assistant tools currently available for this assistant conversation (including ask_user, schedule_followup, and gated extension tools).',
    input: Type.Object({}, { additionalProperties: false }),
    readOnly: true,
    needsTurn: false,
  },
  {
    name: TOOL_CALL_NAME,
    description: 'Invoke a Persona assistant tool by name with JSON arguments (use persona_assistant_tools to inspect available tools and schemas).',
    input: Type.Object(
      {
        name: Type.String({ minLength: 1 }),
        args: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      },
      { additionalProperties: false },
    ),
    needsTurn: true,
  },
];

function toolError(msg: string): Error {
  const err = new Error(msg);
  err.name = 'ToolError';
  return err;
}

function peerOrigin(sessionKey: string): Origin {
  return {
    kind: 'peer',
    principal: { id: PERSONA_RUNTIME_PRINCIPAL_ID, labels: ['external'] },
    evidence: 'device_only',
    via: `persona-runtime:${sessionKey}`,
    adapter: 'persona-runtime',
  };
}

function sessionIdFromKey(sessionKey: string): string | undefined {
  return sessionKey.startsWith('persona-rt:') ? sessionKey.slice('persona-rt:'.length) : undefined;
}

function applyRunMode(kernel: KernelContext, sessionKey: string, mode: string | undefined): void {
  if (!mode) return;
  const m = mode.trim().toLowerCase();
  if (m === 'plan') {
    kernel.runConfig.set(sessionKey, { mode: 'plan', profile: 'restricted' });
  } else if (m === 'bypass' || m === 'bypasspermissions' || m === 'bypass_permissions') {
    kernel.runConfig.set(sessionKey, { mode: 'default', profile: 'bypass' });
  } else if (m === 'default' || m === 'acceptedits' || m === 'accept_edits' || m === 'auto') {
    kernel.runConfig.set(sessionKey, { mode: 'default', profile: null });
  }
}

/** Check whether a shell command preview invokes a Persona command-gate tool's restricted command or script path. */
export function matchShellGateTool(
  preview: string | undefined,
  tools: readonly HubTool[],
): { tool: HubTool; matched: string } | undefined {
  if (!preview) return undefined;
  const trimmed = preview.trim();
  if (!trimmed) return undefined;
  const tokens = trimmed.split(/\s+/);
  const first = tokens[0] ?? '';
  const firstBase = first.split('/').pop() ?? first;
  for (const tool of tools) {
    const cmd = tool.shell?.command?.trim();
    if (cmd && (first === cmd || firstBase === cmd || tokens.includes(cmd))) {
      return { tool, matched: cmd };
    }
    const p = tool.shell?.path?.trim();
    if (p && (trimmed.includes(p) || first === p)) {
      return { tool, matched: p };
    }
  }
  return undefined;
}

/** Check whether a file path preview resolves inside `memoryDir`. */
export function isInsideDir(targetPath: string | undefined, dir: string | undefined, cwd: string): boolean {
  if (!targetPath || !dir) return false;
  const candidate = targetPath.trim().split(/\s+/)[0]?.replace(/^["']|["']$/g, '');
  if (!candidate) return false;
  const absDir = resolvePath(dir);
  const absTarget = isAbsolute(candidate) ? resolvePath(candidate) : resolvePath(cwd, candidate);
  const rel = relative(absDir, absTarget);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function decodeImageBytes(raw: unknown): { bytes: Uint8Array; mime: string } {
  if (!raw || typeof raw !== 'object') {
    throw new RpcError('invalid image payload', 'invalid_image', { delivered: 'none' });
  }
  const obj = raw as Record<string, unknown>;
  let mime = typeof obj.mime === 'string' && obj.mime.trim() ? obj.mime.trim() : typeof obj.mime_type === 'string' && obj.mime_type.trim() ? obj.mime_type.trim() : '';
  let data = typeof obj.data === 'string' ? obj.data.trim() : '';
  if (data.startsWith('data:')) {
    const comma = data.indexOf(',');
    if (comma < 0) throw new RpcError('malformed image data URI', 'invalid_image', { delivered: 'none' });
    const header = data.slice(5, comma);
    if (!mime) mime = header.split(';')[0] || 'image/png';
    data = data.slice(comma + 1);
  }
  if (!mime || !data) {
    throw new RpcError('image requires non-empty mime and base64 data', 'invalid_image', { delivered: 'none' });
  }
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length === 0) {
    throw new RpcError('decoded image is empty', 'invalid_image', { delivered: 'none' });
  }
  return { bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), mime };
}

function formatToolsContextHint(tools: readonly HubTool[]): string | undefined {
  if (tools.length === 0) return undefined;
  const lines = tools.map((t) => {
    const gate = t.shell?.command || t.shell?.path ? ` (replaces shell ${t.shell.command ?? t.shell.path})` : '';
    return `- ${t.name}${gate}${t.description ? `: ${t.description.split('\n')[0]}` : ''}`;
  });
  return `Persona assistant tools available via ${TOOL_CALL_NAME} (inspect schemas with ${TOOL_LIST_NAME}):\n${lines.join('\n')}`;
}

function loadRecordsMap(kernel: KernelContext): Record<string, PersistedSessionMeta> {
  const raw = kernel.records.get(SESSIONS_RECORD_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, PersistedSessionMeta>;
    }
  } catch {
    // ignore corrupt record
  }
  return {};
}

function saveRecordsMap(kernel: KernelContext, map: Record<string, PersistedSessionMeta>): void {
  const keys = Object.keys(map);
  kernel.records.set(SESSIONS_RECORD_KEY, keys.length > 0 ? JSON.stringify(map) : undefined);
}

/**
 * Optional feature module exposing agents-io as a Persona runtime (`caps.assistant`, `caps.supervision_policy`).
 * Off unless `personaRuntime` is configured in the daemon config (with `enabled !== false`).
 */
export const personaRuntimeModule: ModuleManifest<PersonaRuntimeConfig> = {
  id: 'persona-runtime',
  kind: 'feature',
  needs: ['kernel:lanes', 'kernel:events', 'kernel:subscribe', 'kernel:records', 'kernel:blobs', 'kernel:runConfig'],
  features: [FEATURE],
  mcpTools: PERSONA_MCP_TOOLS,
  config: {
    section: 'personaRuntime',
    schema: PersonaRuntimeKeys,
    defaultEnabled: false,
    resolve: (raw, ctx) => {
      const c = (raw ?? {}) as Omit<PersonaRuntimeSection, 'enabled'>;
      const out: PersonaRuntimeConfig = {};
      if (c.runtime !== undefined) out.runtime = ctx.substitute(c.runtime);
      if (c.name !== undefined) out.name = ctx.substitute(c.name);
      if (c.launcher !== undefined) out.launcher = ctx.substitute(c.launcher);
      if (c.socketPath !== undefined) out.socketPath = ctx.path(ctx.substitute(c.socketPath));
      if (c.assistantDir !== undefined) out.assistantDir = ctx.path(ctx.substitute(c.assistantDir));
      if (c.agent !== undefined) out.agent = ctx.substitute(c.agent);
      if (c.answerFirst !== undefined) out.answerFirst = c.answerFirst;
      return out;
    },
  },
  setup: (kernel: KernelContext, cfg: PersonaRuntimeConfig) => {
    let runtime: PersonaRuntime | undefined;
    let driver: AgentsIoRuntimeDriver | undefined;
    let stopping = false;
    const subs = new Map<string, KernelSubscription>();
    const turnEndWaiters = new Map<string, Set<() => void>>();

    const notifyTurnEnd = (sessionKey: string): void => {
      const set = turnEndWaiters.get(sessionKey);
      if (!set) return;
      turnEndWaiters.delete(sessionKey);
      for (const fn of set) fn();
    };

    const waitForTurnEnd = (sessionKey: string, timeoutMs = DEFAULT_INTERRUPT_SETTLE_MS): Promise<boolean> =>
      new Promise((resolve) => {
        let done = false;
        let set = turnEndWaiters.get(sessionKey);
        if (!set) {
          set = new Set();
          turnEndWaiters.set(sessionKey, set);
        }
        const finish = (settled: boolean) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          set?.delete(onEnd);
          if (set && set.size === 0) turnEndWaiters.delete(sessionKey);
          resolve(settled);
        };
        const onEnd = () => finish(true);
        set.add(onEnd);
        const timer = setTimeout(() => finish(false), timeoutMs);
        timer.unref?.();
      });

    const ensureSubscription = (sessionKey: string, fromSeq?: number): void => {
      if (stopping || subs.has(sessionKey)) return;
      const sub = kernel.subscribe(sessionKey, fromSeq !== undefined ? { fromSeq } : undefined);
      subs.set(sessionKey, sub);
      void (async () => {
        try {
          for await (const ev of sub) {
            if (stopping) break;
            driver?.handleSessionEvent(sessionKey, ev);
            if (ev.body.t === 'turn.completed' || ev.body.t === 'turn.interrupted' || ev.body.t === 'turn.failed') {
              notifyTurnEnd(sessionKey);
            }
          }
        } catch (err) {
          if (!stopping) {
            kernel.log('warn', `${sessionKey}: event subscription ended with error: ${(err as Error).message}`);
          }
        } finally {
          if (subs.get(sessionKey) === sub) subs.delete(sessionKey);
        }
      })();
    };

    const stopSubscription = (sessionKey: string): void => {
      const sub = subs.get(sessionKey);
      if (!sub) return;
      subs.delete(sessionKey);
      sub.close();
    };

    return {
      tools: {
        [TOOL_LIST_NAME]: ({ sessionKey }) => {
          const sid = sessionIdFromKey(sessionKey);
          if (!sid || !driver?.isAssistantSession(sid)) {
            throw toolError('Persona assistant tools are only available in Persona assistant sessions.');
          }
          if (!runtime?.hubConnected) {
            return { connected: false, tools: [] };
          }
          return {
            connected: true,
            tools: runtime.assistantTools.map((t) => ({
              name: t.name,
              ...(t.description ? { description: t.description } : {}),
              ...(t.inputSchema ?? t.input_schema ? { inputSchema: t.inputSchema ?? t.input_schema } : {}),
              ...(t.shell ? { shell: t.shell } : {}),
            })),
          };
        },
        [TOOL_CALL_NAME]: async ({ sessionKey, args }) => {
          const sid = sessionIdFromKey(sessionKey);
          if (!sid || !driver?.isAssistantSession(sid)) {
            throw toolError('Persona assistant tools are only available in Persona assistant sessions.');
          }
          if (!runtime?.ready || !runtime.hubConnected) {
            throw toolError('Persona hub is not currently connected.');
          }
          const name = typeof args.name === 'string' ? args.name.trim() : '';
          if (!name) throw toolError('name is required');
          const toolArgs = args.args && typeof args.args === 'object' && !Array.isArray(args.args)
            ? (args.args as Record<string, unknown>)
            : {};
          return runtime.callTool({ name, args: toolArgs, session_id: sid, assistant: true });
        },
      },
      offeredTools: () => (runtime?.hubConnected && runtime.assistantTools.length > 0 ? [TOOL_LIST_NAME, TOOL_CALL_NAME] : []),
      hooks: {
        resolver: (ctx: TurnContext, req?: BodyOf<'request.opened'>) => {
          const sid = sessionIdFromKey(ctx.sessionKey);
          if (!sid) return undefined;
          const session = driver?.getSession(sid);
          const isAssistant = driver?.isAssistantSession(sid) ?? false;

          // 1. Command-gate shell interception: block gated shell commands/paths and name the Persona tool to use.
          if (isAssistant && runtime && req && (req.kind === 'tool_approval' || req.kind === 'permissions')) {
            const gated = matchShellGateTool(req.inputPreview, runtime.assistantTools);
            if (gated) {
              return {
                kind: 'auto',
                decision: {
                  kind: 'deny',
                  message: `Shell command "${gated.matched}" is gated; call Persona tool "${gated.tool.name}" via ${TOOL_CALL_NAME} instead.`,
                },
              };
            }
          }

          // 2. Plan mode is read-only.
          const mode = session?.permissionMode?.toLowerCase();
          if (mode === 'plan' && req && (req.kind === 'file_change' || req.risk?.writes || req.risk?.elevated)) {
            return {
              kind: 'auto',
              decision: { kind: 'deny', message: 'Plan mode is read-only; writes and elevated commands are not allowed.' },
            };
          }

          // 3. Changes inside memory_dir are auto-allowed outside plan mode.
          if (
            session?.memoryDir &&
            mode !== 'plan' &&
            req &&
            req.kind === 'file_change' &&
            isInsideDir(req.inputPreview, session.memoryDir, session.cwd)
          ) {
            return { kind: 'auto', decision: { kind: 'allow_once' } };
          }

          return { kind: 'human', principals: [PERSONA_RUNTIME_PRINCIPAL_ID], routes: [] };
        },
      },
      start: async () => {
        stopping = false;
        const backend: AgentsIoRuntimeBackend = {
          async openSession({ sessionKey, cwd, mode }) {
            applyRunMode(kernel, sessionKey, mode);
            await kernel.lanes.open(sessionKey, cfg.agent, cwd ? { cwd } : undefined);
            ensureSubscription(sessionKey);
          },
          async sendInput({ sessionKey, text, images, context, clientMsgId, assistant, mode, assistantTools }) {
            ensureSubscription(sessionKey);
            applyRunMode(kernel, sessionKey, mode);

            const content: ContentBlock[] = [];
            const contextParts: string[] = [];
            if (context && context.trim()) contextParts.push(context.trim());
            if (assistant && assistantTools && assistantTools.length > 0) {
              const hint = formatToolsContextHint(assistantTools);
              if (hint) contextParts.push(hint);
            }
            const composed =
              contextParts.length > 0
                ? `<persona-context>\n${contextParts.join('\n\n')}\n</persona-context>\n\n${text}`
                : text;
            if (composed) content.push({ type: 'text', text: composed });

            if (Array.isArray(images) && images.length > 0) {
              for (const img of images) {
                const { bytes, mime } = decodeImageBytes(img);
                const ref = await kernel.blobs.put(bytes, { mime });
                content.push({ type: 'image', ref, mime });
              }
            }
            if (content.length === 0) content.push({ type: 'text', text: '' });

            const res = await kernel.lanes.input(sessionKey, {
              content,
              origin: peerOrigin(sessionKey),
              replyRoute: null,
              channelContext: {
                ...(clientMsgId ? { clientMsgId } : {}),
                ...(contextParts.length > 0 ? { hasPersonaContext: true } : {}),
              },
            });
            if (!res.ok) {
              throw new RpcError(res.reason || 'input refused', 'input_refused', { delivered: 'none' });
            }
            if (res.disposition === 'observe_only') {
              throw new RpcError('input was kept as context only (observe_only)', 'observe_only', { delivered: 'none' });
            }
            return { queued: res.disposition === 'queued' };
          },
          async interrupt(sessionKey) {
            ensureSubscription(sessionKey);
            const settledPromise = waitForTurnEnd(sessionKey);
            const outcome = await kernel.lanes.command({ type: 'interrupt', sessionKey }, peerOrigin(sessionKey));
            if (!outcome.ok) {
              notifyTurnEnd(sessionKey);
              if (outcome.code === 'no_active_turn') return { settled: true };
              throw new RpcError(outcome.message || outcome.code, outcome.code);
            }
            const settled = await settledPromise;
            return settled ? { settled: true } : {};
          },
          async setSupervisionInstructions(sessionKey, instructions) {
            if (!kernel.lanes.setInstructions) {
              throw Object.assign(new Error('kernel does not support per-session instructions'), {
                code: 'assistant_supervision_runtime',
              });
            }
            await kernel.lanes.setInstructions(sessionKey, instructions);
          },
          async resolveRequest(sessionKey: string, requestId: string, decision: Decision) {
            const outcome = await kernel.lanes.command(
              { type: 'resolve', sessionKey, requestId, decision },
              peerOrigin(sessionKey),
            );
            if (!outcome.ok) {
              kernel.log('warn', `${sessionKey}: resolveRequest(${requestId}) refused (${outcome.code}): ${outcome.message}`);
            }
          },
          async fallbackResolve() {
            return { kind: 'deny', message: 'Interaction was dismissed on the phone.' };
          },
          async closeSession(sessionKey) {
            stopSubscription(sessionKey);
          },
          loadPersistedSessions() {
            return Object.values(loadRecordsMap(kernel));
          },
          savePersistedSession(meta) {
            const map = loadRecordsMap(kernel);
            map[meta.id] = meta;
            saveRecordsMap(kernel, map);
          },
          deletePersistedSession(sessionId) {
            const map = loadRecordsMap(kernel);
            if (Object.hasOwn(map, sessionId)) {
              delete map[sessionId];
              saveRecordsMap(kernel, map);
            }
          },
          readSessionEvents(sessionKey) {
            return kernel.events(sessionKey, 0);
          },
          ensureSubscribed(sessionKey, fromSeq) {
            ensureSubscription(sessionKey, fromSeq);
          },
        };

        const opts: PersonaRuntimeOptions & { assistantDir?: string } = {
          ...(cfg.runtime ? { runtime: cfg.runtime } : {}),
          ...(cfg.name ? { name: cfg.name } : {}),
          ...(cfg.launcher ? { launcher: cfg.launcher } : {}),
          ...(cfg.socketPath ? { socketPath: cfg.socketPath } : {}),
          ...(cfg.assistantDir ? { assistantDir: cfg.assistantDir } : {}),
          ...(cfg.answerFirst ? { answerFirst: cfg.answerFirst } : {}),
          assistant: true,
          supervisionPolicy: typeof kernel.lanes.setInstructions === 'function',
          log: (msg) => kernel.log('info', msg),
        };

        const created = createAgentsIoPersonaRuntime(backend, opts);
        runtime = created.runtime;
        driver = created.driver;
        driver.rehydrateAll();
        runtime.start();
      },
      features: () => (runtime ? [FEATURE] : []),
      status: () =>
        runtime
          ? {
              runtime: runtime.id,
              connected: runtime.ready,
              hubConnected: runtime.hubConnected,
              assistantTools: runtime.assistantTools.length,
              subscriptions: subs.size,
            }
          : undefined,
      stop: async () => {
        stopping = true;
        for (const sk of [...turnEndWaiters.keys()]) notifyTurnEnd(sk);
        for (const sub of subs.values()) sub.close();
        subs.clear();
        runtime?.stop();
        runtime = undefined;
        driver = undefined;
      },
    };
  },
};
