import type { ModuleManifest } from '@agents-io/protocol';
import { createAgentsIoPersonaRuntime, type AgentsIoRuntimeBackend } from './driver.js';
import type { PersonaRuntimeOptions } from './runtime.js';

export interface PersonaRuntimeSection {
  enabled?: boolean;
  runtime?: string;
  name?: string;
  launcher?: string;
  socketPath?: string;
  assistantDir?: string;
  answerFirst?: 'auto' | 'phone' | 'local';
}

const PersonaRuntimeSectionSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    enabled: { type: 'boolean' },
    runtime: { type: 'string', minLength: 1, maxLength: 64 },
    name: { type: 'string', minLength: 1, maxLength: 80 },
    launcher: { type: 'string', minLength: 1, maxLength: 64 },
    socketPath: { type: 'string', minLength: 1 },
    assistantDir: { type: 'string', minLength: 1 },
    answerFirst: { enum: ['auto', 'phone', 'local'] },
  },
} as const;

/**
 * Optional feature module exposing agents-io as a Persona runtime (`caps.assistant`).
 * Off unless `personaRuntime` is configured with `enabled !== false`.
 */
export const personaRuntimeModule: ModuleManifest<PersonaRuntimeSection> = {
  id: 'persona-runtime',
  configKey: 'personaRuntime',
  configSchema: PersonaRuntimeSectionSchema,
  resolve(raw) {
    if (!raw) return { enabled: false, settings: {} };
    const cfg = raw as PersonaRuntimeSection;
    return { enabled: cfg.enabled !== false, settings: cfg };
  },
  start(settings, kernel) {
    const backend: AgentsIoRuntimeBackend = {
      async sendInput({ sessionKey, text, context, clientMsgId }) {
        const composed = context ? `<persona-context>\n${context}\n</persona-context>\n\n${text}` : text;
        await kernel.lanes.input(sessionKey, {
          content: [{ type: 'text', text: composed }],
          origin: {
            kind: 'peer',
            principal: { id: 'external:persona-runtime', labels: ['external'] },
            evidence: 'device_only',
            via: `persona-runtime:${sessionKey}`,
            adapter: 'persona-runtime',
          },
          replyRoute: null,
          channelContext: {
            ...(clientMsgId ? { clientMsgId } : {}),
            ...(context ? { hasPersonaContext: true } : {}),
          },
        });
      },
      async interrupt() {
        return { settled: true };
      },
    };

    const opts: PersonaRuntimeOptions & { assistantDir?: string } = {
      ...(settings.runtime ? { runtime: settings.runtime } : {}),
      ...(settings.name ? { name: settings.name } : {}),
      ...(settings.launcher ? { launcher: settings.launcher } : {}),
      ...(settings.socketPath ? { socketPath: settings.socketPath } : {}),
      ...(settings.assistantDir ? { assistantDir: settings.assistantDir } : {}),
      ...(settings.answerFirst ? { answerFirst: settings.answerFirst } : {}),
      assistant: true,
      log: (msg) => kernel.log('info', msg),
    };

    const { runtime } = createAgentsIoPersonaRuntime(backend, opts);
    runtime.start();

    return {
      features: () => ['persona.runtime'],
      status: () => ({
        runtime: runtime.id,
        connected: runtime.ready,
        hubConnected: runtime.hubConnected,
        assistantTools: runtime.assistantTools.length,
      }),
      stop: async () => {
        runtime.stop();
      },
    };
  },
};
