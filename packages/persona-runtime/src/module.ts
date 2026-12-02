import { Type, type Static, type TObject } from '@sinclair/typebox';
import type {
  Decision,
  KernelContext,
  KernelSubscription,
  ModuleManifest,
  Origin,
  TurnContext,
} from '@agents-io/protocol';
import {
  AgentsIoRuntimeDriver,
  createAgentsIoPersonaRuntime,
  type AgentsIoRuntimeBackend,
} from './driver.js';
import type { PersonaRuntime, PersonaRuntimeOptions } from './runtime.js';

const FEATURE = 'persona.runtime';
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

function peerOrigin(sessionKey: string): Origin {
  return {
    kind: 'peer',
    principal: { id: PERSONA_RUNTIME_PRINCIPAL_ID, labels: ['external'] },
    evidence: 'device_only',
    via: `persona-runtime:${sessionKey}`,
    adapter: 'persona-runtime',
  };
}

/**
 * Optional feature module exposing agents-io as a Persona runtime (`caps.assistant`).
 * Off unless `personaRuntime` is configured in the daemon config (with `enabled !== false`).
 */
export const personaRuntimeModule: ModuleManifest<PersonaRuntimeConfig> = {
  id: 'persona-runtime',
  kind: 'feature',
  needs: ['kernel:lanes', 'kernel:events', 'kernel:subscribe', 'kernel:records', 'kernel:blobs', 'kernel:runConfig'],
  features: [FEATURE],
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

    const ensureSubscription = (sessionKey: string, fromSeq?: number): void => {
      if (stopping || subs.has(sessionKey)) return;
      const sub = kernel.subscribe(sessionKey, fromSeq !== undefined ? { fromSeq } : undefined);
      subs.set(sessionKey, sub);
      void (async () => {
        try {
          for await (const ev of sub) {
            if (stopping) break;
            driver?.handleSessionEvent(sessionKey, ev);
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
      hooks: {
        resolver: (ctx: TurnContext) => {
          if (!ctx.sessionKey.startsWith('persona-rt:')) return undefined;
          return { kind: 'human', principals: [PERSONA_RUNTIME_PRINCIPAL_ID], routes: [] };
        },
      },
      start: async () => {
        stopping = false;
        const backend: AgentsIoRuntimeBackend = {
          async openSession({ sessionKey }) {
            await kernel.lanes.open(sessionKey, cfg.agent);
            ensureSubscription(sessionKey);
          },
          async sendInput({ sessionKey, text, context, clientMsgId }) {
            ensureSubscription(sessionKey);
            const composed = context ? `<persona-context>\n${context}\n</persona-context>\n\n${text}` : text;
            const res = await kernel.lanes.input(sessionKey, {
              content: [{ type: 'text', text: composed }],
              origin: peerOrigin(sessionKey),
              replyRoute: null,
              channelContext: {
                ...(clientMsgId ? { clientMsgId } : {}),
                ...(context ? { hasPersonaContext: true } : {}),
              },
            });
            if (res.ok && res.disposition === 'queued') return { queued: true };
          },
          async interrupt(sessionKey) {
            const outcome = await kernel.lanes.command({ type: 'interrupt', sessionKey }, peerOrigin(sessionKey));
            if (!outcome.ok && outcome.code === 'no_active_turn') return { settled: true };
            return { settled: false };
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
          async closeSession(sessionKey) {
            stopSubscription(sessionKey);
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
          log: (msg) => kernel.log('info', msg),
        };

        const created = createAgentsIoPersonaRuntime(backend, opts);
        runtime = created.runtime;
        driver = created.driver;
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
        for (const sub of subs.values()) sub.close();
        subs.clear();
        runtime?.stop();
        runtime = undefined;
        driver = undefined;
      },
    };
  },
};
