import type {
  HarnessAdapter,
  HarnessCaps,
  HarnessDeclarations,
  HarnessOpenArgs,
  SessionEnvSupport,
} from '@agents-io/protocol';
import { deriveOpId, PersonaHubClient, type PersonaSessionRef } from './client.js';
import { parseNativeId } from './map.js';
import { PersonaSession } from './session.js';
import type { PersonaLog, PersonaWsAuthMode } from './ws.js';

export interface PersonaHarnessOptions {
  /** Adapter id (default `'persona'`). */
  id?: string;
  /** Persona Hub base URL (e.g. `http://127.0.0.1:8080` or `https://...`). */
  baseUrl: string;
  /** Scoped API/device credential token (`agents.read` + `agents.control`). Never logged. */
  token: string;
  /** WebSocket endpoint path (default `'/api/v1/ws'`). */
  wsPath?: string;
  /** WebSocket auth mechanism (`'header'` or `'query'`, default `'header'`). */
  wsAuthMode?: PersonaWsAuthMode;
  /** Optional default target machine id when attaching or launching sessions. */
  defaultMachineId?: string;
  /** Optional default launcher name when starting a new remote session. */
  defaultLauncher?: string;
  /** Interval for HTTP `/items?after_seq` catch-up fallback when WS is unavailable (default `2000`). */
  pollFallbackMs?: number;
  /** HTTP request timeout in ms (default `15000`). */
  timeoutMs?: number;
  /** Initial WS reconnect backoff delay in ms (default `200`). */
  initialReconnectMs?: number;
  /** Maximum WS reconnect backoff delay in ms (default `10000`). */
  maxReconnectMs?: number;
  /** User-facing display name (default `'Persona Hub'`). */
  displayName?: string;
  /** Optional logger; credentials are never passed here. */
  log?: PersonaLog;
  /** Optional fetch implementation override (for tests). */
  fetch?: typeof globalThis.fetch;
}

export interface PersonaOpenOptions {
  machineId?: string;
  sessionId?: string;
  launcher?: string;
  host?: string;
  permissionMode?: string;
  speed?: string;
  preface?: boolean;
  afterSeq?: number;
}

export const PERSONA_SESSION_ENV_REFUSED: SessionEnvSupport = {
  refused: 'remote hub sessions do not take local child-process env',
};

export const PERSONA_DECLARATIONS: HarnessDeclarations = {
  adopts: true,
  sessionEnv: PERSONA_SESSION_ENV_REFUSED,
  displayName: 'Persona Hub',
};

/**
 * HarnessAdapter that drives remote/external agent sessions managed through a Persona Hub API.
 * External sessions outlive agents-io restarts (`adopts = true`, `detach()`).
 */
export class PersonaHarness implements HarnessAdapter {
  readonly id: string;
  /** A resume attaches to the Hub session as it is (`resolveTarget`): only a new launch takes the run's model and effort. */
  readonly resumeAppliesRun = false;
  readonly adopts = true;
  readonly sessionEnv: SessionEnvSupport = PERSONA_SESSION_ENV_REFUSED;
  readonly displayName?: string;

  private readonly client: PersonaHubClient;
  private readonly sessions = new Set<PersonaSession>();
  private readonly log: PersonaLog;

  constructor(private readonly opts: PersonaHarnessOptions) {
    this.id = opts.id ?? 'persona';
    this.displayName = opts.displayName ?? PERSONA_DECLARATIONS.displayName;
    this.log = opts.log ?? (() => {});
    this.client = new PersonaHubClient({
      baseUrl: opts.baseUrl,
      token: opts.token,
      timeoutMs: opts.timeoutMs,
      fetch: opts.fetch,
    });
  }

  /** Expose the underlying Hub HTTP client for diagnostics or advanced callers. */
  get hubClient(): PersonaHubClient {
    return this.client;
  }

  async probe(): Promise<{ version: string; caps: HarnessCaps }> {
    const res = await this.client.probe();
    return { version: res.version, caps: res.caps };
  }

  async open(args: HarnessOpenArgs): Promise<PersonaSession> {
    const openOpts = (args.options ?? {}) as PersonaOpenOptions;
    const { ref, launched } = await this.resolveTarget(args, openOpts);

    const session = new PersonaSession({
      client: this.client,
      baseUrl: this.opts.baseUrl,
      token: this.opts.token,
      wsPath: this.opts.wsPath,
      wsAuthMode: this.opts.wsAuthMode,
      machineId: ref.machineId,
      sessionId: ref.sessionId,
      pollFallbackMs: this.opts.pollFallbackMs,
      initialReconnectMs: this.opts.initialReconnectMs,
      maxReconnectMs: this.opts.maxReconnectMs,
      includePreface: openOpts.preface !== false,
      initialAfterSeq: typeof openOpts.afterSeq === 'number' ? openOpts.afterSeq : undefined,
      log: this.log,
      onClosed: () => {
        this.sessions.delete(session);
      },
    });

    this.sessions.add(session);
    try {
      await session.connect(launched);
    } catch (err) {
      session.detach();
      throw err;
    }
    return session;
  }

  private async resolveTarget(
    args: HarnessOpenArgs,
    openOpts: PersonaOpenOptions,
  ): Promise<{ ref: PersonaSessionRef; launched: boolean }> {
    if (args.resume) {
      const parsed = parseNativeId(args.resume);
      if (!parsed) {
        throw new Error(
          `persona harness: invalid resume target ${JSON.stringify(args.resume)}; expected "<machine_id>/<session_id>"`,
        );
      }
      return { ref: parsed, launched: false };
    }

    const optSessionId = typeof openOpts.sessionId === 'string' ? openOpts.sessionId.trim() : '';
    const optMachineId =
      typeof openOpts.machineId === 'string' && openOpts.machineId.trim()
        ? openOpts.machineId.trim()
        : this.opts.defaultMachineId?.trim() ?? '';

    if (optSessionId) {
      if (!optMachineId) {
        throw new Error(
          'persona harness: options.sessionId requires options.machineId or defaultMachineId',
        );
      }
      return { ref: { machineId: optMachineId, sessionId: optSessionId }, launched: false };
    }

    const launcher =
      typeof openOpts.launcher === 'string' && openOpts.launcher.trim()
        ? openOpts.launcher.trim()
        : this.opts.defaultLauncher?.trim() ?? '';

    if (launcher) {
      if (!optMachineId) {
        throw new Error(
          'persona harness: launching a new session requires options.machineId or defaultMachineId',
        );
      }
      const opId = deriveOpId(`session-start:${args.sessionKey}:${args.generation}`);
      const ref = await this.client.startSession({
        machineId: optMachineId,
        launcher,
        opId,
        cwd: args.cwd || undefined,
        model: args.run?.model || undefined,
        effort: args.run?.effort,
        permissionMode: typeof openOpts.permissionMode === 'string' ? openOpts.permissionMode : undefined,
        host: typeof openOpts.host === 'string' ? openOpts.host : undefined,
        speed: typeof openOpts.speed === 'string' ? openOpts.speed : undefined,
      });
      return { ref, launched: true };
    }

    throw new Error(
      'persona harness: cannot open session without resume ("<machine_id>/<session_id>"), options.machineId + options.sessionId, or a configured launcher',
    );
  }

  /**
   * Detach all open sessions without interrupting remote Hub sessions or emitting further events.
   */
  async detach(): Promise<void> {
    for (const session of [...this.sessions]) {
      session.detach();
    }
    this.sessions.clear();
  }

  /** Close all open sessions cleanly. */
  async dispose(): Promise<void> {
    const active = [...this.sessions];
    this.sessions.clear();
    await Promise.all(active.map((s) => s.close('persona harness disposed')));
  }
}
