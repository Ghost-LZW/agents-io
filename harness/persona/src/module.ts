import { Type, type Static } from '@sinclair/typebox';
import type { HarnessModule } from '@agents-io/protocol';
import { PERSONA_DECLARATIONS, PersonaHarness } from './harness.js';
import type { PersonaWsAuthMode } from './ws.js';

/** A `use: "persona"` instance's own config keys (beside common harness instance keys). */
const Instance = Type.Object({
  /** Persona Hub base URL (e.g. `http://127.0.0.1:8080` or `https://...`). */
  baseUrl: Type.String({ minLength: 1 }),
  /** Scoped API/device credential token (`env:NAME`, never logged) with `agents.read` and `agents.control` scopes. */
  token: Type.String({ minLength: 1, 'x-credential': true }),
  /** WebSocket event stream path (default `'/api/v1/ws'`). */
  wsPath: Type.Optional(Type.String({ minLength: 1 })),
  /** WebSocket auth mode: `'header'` (`Authorization: Bearer <token>`) or `'query'` (`?token=<token>`). Default `'header'`. */
  wsAuthMode: Type.Optional(Type.Union([Type.Literal('header'), Type.Literal('query')])),
  /** Optional default target machine id. */
  defaultMachineId: Type.Optional(Type.String({ minLength: 1 })),
  /** Optional default launcher when starting a new remote session. */
  defaultLauncher: Type.Optional(Type.String({ minLength: 1 })),
  /** Interval in ms for HTTP `/items?after_seq` catch-up fallback when WS is unavailable (default `2000`). */
  pollFallbackMs: Type.Optional(Type.Integer({ minimum: 100 })),
  /** HTTP request timeout in ms (default `15000`). */
  timeoutMs: Type.Optional(Type.Integer({ minimum: 100 })),
  /** Optional user-facing display name. */
  displayName: Type.Optional(Type.String({ minLength: 1 })),
});

/** Resolved launch configuration for a `persona` harness instance. */
export interface PersonaHarnessLaunch {
  baseUrl: string;
  /** Resolved credential token (never logged). */
  token: string;
  wsPath?: string;
  wsAuthMode?: PersonaWsAuthMode;
  defaultMachineId?: string;
  defaultLauncher?: string;
  pollFallbackMs?: number;
  timeoutMs?: number;
  displayName?: string;
}

export interface PersonaHarnessModule extends HarnessModule<PersonaHarnessLaunch> {
  /** Identifies credential paths within a `persona` harness entry (`token`). */
  isCredential(path: readonly string[], entry?: unknown): boolean;
}

/** Whether a config path within a `persona` harness entry holds a credential. */
export function isPersonaCredential(path: readonly string[], _entry?: unknown): boolean {
  if (path.length === 1 && path[0] === 'token') return true;
  if (path.length === 2 && path[0] === 'config' && path[1] === 'token') return true;
  return false;
}

function validateHttpUrl(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'must use http:// or https://';
    }
    return undefined;
  } catch {
    return 'must be a valid http(s) URL';
  }
}

export const personaHarnessModule: PersonaHarnessModule = {
  kind: 'persona',
  schema: Instance,
  declares: PERSONA_DECLARATIONS,
  isCredential: isPersonaCredential,

  resolve(entry, ctx) {
    const x = entry as Static<typeof Instance>;
    const urlErr = validateHttpUrl(x.baseUrl);
    if (urlErr) {
      ctx.fail(`${ctx.where}.baseUrl: ${urlErr}`);
    }

    let token = x.token;
    let unavailable: string | undefined;
    if (x.token.startsWith('env:')) {
      const varName = x.token.slice(4);
      const resolved = ctx.secrets.value(varName, `${ctx.where}.token`);
      if (resolved === undefined) {
        token = '';
        unavailable = `${ctx.where}.token: environment variable ${varName} is not set`;
      } else {
        token = resolved;
      }
    }

    const wsPath = x.wsPath ? (x.wsPath.startsWith('/') ? x.wsPath : `/${x.wsPath}`) : undefined;
    const launch: PersonaHarnessLaunch = {
      baseUrl: x.baseUrl.replace(/\/+$/, ''),
      token,
      ...(wsPath ? { wsPath } : {}),
      ...(x.wsAuthMode ? { wsAuthMode: x.wsAuthMode } : {}),
      ...(x.defaultMachineId ? { defaultMachineId: x.defaultMachineId } : {}),
      ...(x.defaultLauncher ? { defaultLauncher: x.defaultLauncher } : {}),
      ...(x.pollFallbackMs !== undefined ? { pollFallbackMs: x.pollFallbackMs } : {}),
      ...(x.timeoutMs !== undefined ? { timeoutMs: x.timeoutMs } : {}),
      ...(x.displayName ? { displayName: x.displayName } : {}),
    };
    return unavailable ? { launch, unavailable } : { launch };
  },

  create(init) {
    const x = init.launch;
    return new PersonaHarness({
      id: init.name,
      baseUrl: x.baseUrl,
      token: x.token,
      ...(x.wsPath ? { wsPath: x.wsPath } : {}),
      ...(x.wsAuthMode ? { wsAuthMode: x.wsAuthMode } : {}),
      ...(x.defaultMachineId ? { defaultMachineId: x.defaultMachineId } : {}),
      ...(x.defaultLauncher ? { defaultLauncher: x.defaultLauncher } : {}),
      ...(x.pollFallbackMs !== undefined ? { pollFallbackMs: x.pollFallbackMs } : {}),
      ...(x.timeoutMs !== undefined ? { timeoutMs: x.timeoutMs } : {}),
      ...(x.displayName ? { displayName: x.displayName } : {}),
      log: init.log,
    });
  },
};
