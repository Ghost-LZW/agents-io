import { spawn, type ChildProcess } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import type { BlobAccess, HarnessAdapter, HarnessCaps, HarnessDeclarations, HarnessOpenArgs, HarnessSession, ModelArgRule, ModelLaunch, OwnProcessArgs, SessionEnvSupport } from '@agents-io/protocol';
import {
  client,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientConnection,
  type InitializeResponse,
  type LoadSessionResponse,
  type McpServer,
  type NewSessionResponse,
  type PromptResponse,
  type SessionNotification,
} from '@agentclientprotocol/sdk';
import { ACP_FLAVORS, flavorFor, withDefaults, type AcpCommand, type AcpFlavor } from './flavors.js';
import { offersEffort } from './agy-options.js';
import { acpChoices } from './choices.js';
import { methodsFrom, webLink, signInCommand, type AcpAuthHooks, type AcpInspection } from './inspect.js';
import { extensionCapabilities, obj, str, promptFailure } from './dialects.js';
import { cancelled } from './questions.js';
import { recordStream, type AcpTranscriptTap } from './record.js';
import { steeringMode } from './steering.js';
import { AcpSession, type AcpLink, type AcpPrompt } from './session.js';

/*
 * The ACP harness: any Agent Client Protocol agent (agentclientprotocol.com) as a `HarnessAdapter`.
 * One agent process per adapter, started by the first `probe` or `open`, serves every session of
 * the instance over JSON-RPC on stdio (the official SDK, `@agentclientprotocol/sdk`, v1); a launched
 * session's env or a task run gets a process of its own (`ownProcess`). What it can do comes from
 * the agent's `initialize` answer and each session's `session/new` / `session/load` answer. The
 * client capabilities offered are form and URL elicitation: no `fs`, no `terminal`, so the agent reads,
 * writes and runs things itself, under its own permissions, and asks for permission
 * (`session/request_permission`) as it decides. A process that exits ends its sessions; the next
 * `probe` or `open` starts another, and a session resumes there with `session/load`. A session
 * closed while the agent goes on with its prompt (it would not stop at `session/cancel`) leaves the
 * prompt with the process (`Proc.running`): updates carry no turn id, so until it answers what it
 * streams is no session's, and `open` resumes that id only once it has answered (waiting at most
 * `cancelTimeoutMs`), else starts a new session.
 */

export type AcpLog = (level: 'debug' | 'info' | 'warn' | 'error' | 'fatal', msg: string, data?: unknown) => void;

export interface AcpHarnessOptions {
  /** The agent program: a path or a name looked up on PATH. */
  command: string;
  /** Its arguments, as written: other local users can read them (`ps`), so no secrets here. */
  args?: string[];
  /** The agent's environment over the host's; `undefined` removes a variable. SECRET: never logged. */
  env?: Readonly<Record<string, string | undefined>>;
  /** The agent process's working directory (default the host's); each session works in its own (`open`'s `cwd`). */
  cwd?: string;
  /** The adapter's id (default `acp`). */
  id?: string;
  /** Its quirks (`ACP_FLAVORS` by name, or one of your own). Default: the one matching the agent's `agentInfo`, else `generic`. */
  flavor?: string | AcpFlavor;
  /**
   * Instance profiles: profile name → `{ mode }`, the session mode a turn of that profile runs in
   * (`session/set_mode`). Without one, `bypass` runs in the mode the session opened in and every
   * other profile in the agent's asking mode (the flavor's `restrictedMode`), or does not start.
   */
  profiles?: Readonly<Record<string, Record<string, unknown>>>;
  /**
   * How the host's MCP endpoint (`HarnessOpenArgs.mcp`) reaches the agent: `http` (an `http` MCP
   * server with the bearer token as a header; the agent must advertise `mcpCapabilities.http`) or
   * `stdio-bridge` (a stdio MCP server, this package's `bin/mcp-stdio-bridge.mjs`, which forwards to
   * the endpoint; every agent takes stdio). Default: `http` when the agent advertises it, else `stdio-bridge`.
   */
  mcp?: 'http' | 'stdio-bridge';
  /** The name the agent sees the host's MCP server by. Default `agents-io`. */
  mcpServerName?: string;
  /** The harness's name in replies (default: the flavor's, else the instance's). */
  displayName?: string;
  /** The session mode Plan mode selects (default: the flavor's, `plan`). Declares Plan mode before any session has shown it. */
  planMode?: string;
  /** The command that compacts a session's context (default: `/compact` once the agent advertises `compact`). */
  compact?: string;
  /** Offer form and URL elicitation, so the agent can ask questions or open URL confirmations (`caps.questions`). Default true. */
  elicitation?: boolean;
  /** Authenticate with this method (`authenticate`, one of the agent's `authMethods`) after `initialize`. */
  authMethod?: string;
  /** Managed tools can receive session instructions in the first regular prompt when unsupported by the server. */
  instructionFallback?: 'prompt';
  /** Apply to new sessions only. A resumed thread owns its original executor. */
  executionEnvironment?: string;
  /** Only attached to an isolated management process. Never log the account interaction. */
  login?: AcpAuthHooks;
  /** The host's blob store, read-only: images and files of inputs. */
  blobs?: BlobAccess;
  log?: AcpLog;
  /** Timeout of `initialize`, `session/new`, `session/load` and the other setup requests. Default 60 s. */
  requestTimeoutMs?: number;
  /**
   * How long an interrupted turn waits for the agent to stop before it ends anyway; how long the
   * next turn then waits for the agent to answer that prompt before the session is closed and opened
   * again; and how long, `session/close` answered, the prompt still has to answer before the same
   * session is loaded again (else a new one is started). As long, `open` of a closed session's id
   * waits for a prompt the agent still runs there before it loads it (else starts a new one). Default 15 s.
   */
  cancelTimeoutMs?: number;
  /** How long the agent has to exit after its stdin closes (`dispose`), and then after SIGTERM, before it is killed. Default 1 s. */
  shutdownGraceMs?: number;
  /** Every JSON-RPC message of the connection, both ways (a transcript recorder's tap, docs/design/conformance-fixtures §2). */
  record?: AcpTranscriptTap;
}

/**
 * Source of the stdio MCP server that forwards JSON-RPC messages to the host's HTTP MCP endpoint
 * (`mcp: "stdio-bridge"`): embedded here so single-file binaries have no source-relative file dependency.
 */
export const MCP_STDIO_BRIDGE_SOURCE = `import { createInterface } from 'node:readline';

const url = process.env.AIO_MCP_URL;
const token = process.env.AIO_MCP_TOKEN;
if (!url || !token) {
  process.stderr.write('[agents-io mcp bridge] AIO_MCP_URL / AIO_MCP_TOKEN missing\\n');
  process.exit(2);
}

let session;
let pending = 0;
let ended = false;
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const done = () => {
  if (ended && pending === 0) process.exit(0);
};

async function forward(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const id = msg && typeof msg === 'object' && 'id' in msg && 'method' in msg ? msg.id : undefined;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: \`Bearer \${token}\`,
        ...(session ? { 'mcp-session-id': session } : {}),
      },
      body: line,
    });
    session = res.headers.get('mcp-session-id') ?? session;
    const type = res.headers.get('content-type') ?? '';
    const body = await res.text();
    if (!res.ok) {
      if (id !== undefined) out({ jsonrpc: '2.0', id, error: { code: -32603, message: \`the host MCP endpoint answered \${res.status}\` } });
      return;
    }
    if (type.includes('text/event-stream')) {
      for (const event of body.split(/\\r?\\n\\r?\\n/)) {
        const data = event
          .split(/\\r?\\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart())
          .join('\\n');
        if (data) out(JSON.parse(data));
      }
    } else if (body.trim()) {
      const v = JSON.parse(body);
      for (const m of Array.isArray(v) ? v : [v]) out(m);
    }
  } catch (e) {
    if (id !== undefined) out({ jsonrpc: '2.0', id, error: { code: -32603, message: \`the host MCP endpoint is unreachable: \${e instanceof Error ? e.message : String(e)}\` } });
  }
}

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (!line.trim()) return;
  pending++;
  void forward(line).finally(() => {
    pending--;
    done();
  });
});
lines.on('close', () => {
  ended = true;
  done();
});`;

const CLIENT_INFO = { name: 'agents-io', title: 'agents-io', version: '0.1.0' };

class Timeout extends Error {}
function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Timeout(`${what}: no answer within ${ms}ms`)), ms);
      timer.unref?.();
    }),
  ]);
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** The last few lines of `s`, on one line. */
const lastLines = (s: string) => s.trim().split('\n').slice(-3).join(' | ');

/** One running agent process and its connection. */
interface Proc {
  child: ChildProcess;
  conn: ClientConnection;
  init: InitializeResponse;
  sessions: Map<string, AcpSession>;
  /** Updates for a session id no session has yet (a `session/new` answer may come after them). */
  early: Map<string, SessionNotification[]>;
  /** Prompts the agent has not answered for an id no session holds now (closed, or opened again as a new one): session id → the prompt. */
  running: Map<string, AcpPrompt>;
  gone: boolean;
  /** Why it is gone, once it is. */
  closed: Promise<string>;
  stderr: { tail: string };
}

export const ACP_DECLARATIONS = Object.freeze({
  /** One process serves every session: a launched session's env gets a process of its own. */
  sessionEnv: 'own-process' as const,
  /** A resolved model's process settings run on a process of the session's own (`ownProcess`). */
  modelLaunch: 'own-process' as const,
  /**
   * What a model resolver's arguments may set (INVARIANTS PL-8): `--model` and `--effort`,
   * mapped to `RunSpec.model` / `RunSpec.effort`.
   */
  modelArgs: Object.freeze([
    Object.freeze({ flag: '--model', to: 'model' } as const),
    Object.freeze({ flag: '--effort', to: 'effort' } as const),
  ]),
}) satisfies HarnessDeclarations;

export class AcpHarness implements HarnessAdapter {
  readonly id: string;
  private proc: Proc | undefined;
  private starting: Promise<Proc> | undefined;
  private ended = false;
  private inspecting = false;
  private readonly log: AcpLog;
  private readonly requestTimeoutMs: number;
  /** What sessions showed: the session modes the agent offers, the commands it advertises. */
  private seen: { effort?: boolean; modes?: readonly string[]; commands?: readonly AcpCommand[] } = {};
  private flavorPicked: AcpFlavor | undefined;
  private agentInfo: InitializeResponse['agentInfo'];

  constructor(private readonly o: AcpHarnessOptions) {
    this.id = o.id ?? 'acp';
    this.log = o.log ?? (() => {});
    this.requestTimeoutMs = o.requestTimeoutMs ?? 60_000;
    if (typeof o.flavor === 'string' && !ACP_FLAVORS[o.flavor]) throw new Error(`unknown ACP flavor ${JSON.stringify(o.flavor)} (known: ${Object.keys(ACP_FLAVORS).join(', ')})`);
  }

  /** The flavor: the configured one, else the one the agent's `initialize` answer picked, else generic. */
  private get flavor(): AcpFlavor {
    const f = this.o.flavor;
    if (typeof f === 'string') return ACP_FLAVORS[f]!;
    return f ?? this.flavorPicked ?? ACP_FLAVORS.generic!;
  }

  // ---- static declarations: the instance's, then what its sessions showed ----

  get displayName(): string | undefined {
    return this.o.displayName ?? this.flavor.displayName;
  }

  /** Plan mode: configured (`planMode`), or a session showed the flavor's plan mode among the agent's modes. */
  get modes(): readonly 'plan'[] | undefined {
    if (this.o.planMode !== undefined) return ['plan'];
    const plan = withDefaults(this.flavor).planMode;
    return this.seen.modes?.includes(plan) ? ['plan'] : undefined;
  }

  /** Compaction: configured (`compact`), or the command the flavor finds among those the agent advertised. */
  get compact(): { readonly command: string } | undefined {
    const command = this.o.compact ?? (this.seen.commands ? withDefaults(this.flavor).compactCommand(this.seen.commands) : undefined);
    return command ? { command } : undefined;
  }

  /** One process serves every session: a launched session's env gets a process of its own. */
  readonly sessionEnv: SessionEnvSupport = ACP_DECLARATIONS.sessionEnv;
  readonly modelLaunch: ModelLaunch = ACP_DECLARATIONS.modelLaunch;
  readonly modelArgs: readonly ModelArgRule[] = ACP_DECLARATIONS.modelArgs;

  ownProcess(o: OwnProcessArgs): HarnessAdapter {
    const unset = Object.fromEntries((o.unsetEnv ?? []).map((k) => [k, undefined]));
    const a = new AcpHarness({
      ...this.o,
      env: { ...this.o.env, ...o.env, ...unset },
      ...(o.launchArgs?.length ? { args: [...(this.o.args ?? []), ...o.launchArgs] } : {}),
      ...(o.cwd !== undefined ? { cwd: o.cwd } : {}),
    });
    a.seen = this.seen;
    return a;
  }

  // ---- the process ------------------------------------------------------------

  private async connect(): Promise<Proc> {
    if (this.ended) throw new Error(`ACP agent ${this.id} was disposed`);
    if (this.proc && !this.proc.gone) return this.proc;
    this.starting ??= this.start().finally(() => (this.starting = undefined));
    return this.starting;
  }

  private async start(): Promise<Proc> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries({ ...process.env, ...this.o.env })) if (v !== undefined) env[k] = v;
    const child = spawn(this.o.command, this.o.args ?? [], { cwd: this.o.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    // The end of what it wrote on stderr, for messages when it fails; each line goes to the log too.
    const stderr = { tail: '' };
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => {
      stderr.tail = (stderr.tail + d).slice(-4000);
      for (const line of d.split('\n')) if (line.trim()) this.log('debug', `agent stderr: ${line.slice(0, 500)}`);
    });
    child.stdin!.on('error', () => undefined);
    const spawned = new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', (e) => reject(new Error(`cannot start the ACP agent ${this.o.command}: ${e.message}`)));
    });
    // A later error (a failed kill) is not the daemon's to crash on; the exit says what happened.
    child.on('error', () => undefined);
    const closed = new Promise<string>((resolve) => child.once('exit', (code, signal) => resolve(`the ACP agent exited (${signal ? `signal ${signal}` : `code ${code}`})`)));
    await spawned;

    let stream = ndJsonStream(Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>);
    if (this.o.record) stream = recordStream(stream, this.o.record);
    const sessions = new Map<string, AcpSession>();
    const early = new Map<string, SessionNotification[]>();
    const running = new Map<string, AcpPrompt>();
    const identity = (p: unknown) => p as never;
    const app = client({ name: 'agents-io' })
      // Taken as sent (no schema check): an update of a shape or type this SDK does not know is still routed (and becomes `native`).
      .onNotification('session/update', identity, ({ params }: { params: SessionNotification }) => {
        const s = sessions.get(params?.sessionId);
        if (s) return s.update(params);
        if (typeof params?.sessionId !== 'string') return;
        // What a prompt of a closed session still streams is no session's (nor that id's next open's).
        if (running.has(params.sessionId)) return;
        const q = early.get(params.sessionId) ?? [];
        if (q.length < 64) q.push(params);
        early.set(params.sessionId, q);
        // Kept for a few ids only: one no session takes is dropped first.
        if (early.size > 16) early.delete(early.keys().next().value!);
      })
      .onNotification('antigravity/session/child_update', identity, ({ params }: { params: { rootSessionId?: string } }) => {
        if (typeof params?.rootSessionId === 'string') sessions.get(params.rootSessionId)?.childUpdate(params);
      })
      .onRequest('session/request_permission', identity, ({ params, signal }: { params: { sessionId: string } & Parameters<AcpSession['permission']>[0]; signal: AbortSignal }) => {
        const s = sessions.get(params?.sessionId);
        return s ? s.permission(params, signal) : { outcome: { outcome: 'cancelled' } };
      })
      .onRequest('elicitation/create', identity, ({ params, signal }: { params: { sessionId?: string } & Parameters<AcpSession['elicitation']>[0]; signal: AbortSignal }) => {
        const s = params?.sessionId ? sessions.get(params.sessionId) : undefined;
        if (s) return s.elicitation(params, signal);
        const link = webLink(obj(params)?.url);
        if (this.o.login && link) return this.o.login.url(link, signal, str(obj(params)?.message)?.slice(0, 4096)).then(accepted => ({ action: accepted ? 'accept' : 'decline' }));
        return { action: 'decline' };
      })
      .onNotification('elicitation/complete', identity, () => undefined);
    for (const method of ['opencode/session/child_update', 'antigravity/session/child_update',
      'x.ai/session_notification', 'x.ai/session/update', 'x.ai/task_backgrounded', 'x.ai/task_completed']) {
      for (const name of [method, '_' + method]) {
        if (name === 'antigravity/session/child_update') continue; // registered above
        app.onNotification(name, identity, ({ params }: { params: unknown }) => {
          const data = obj(params);
          if (!data) return;
          if (method.endsWith('/child_update')) {
            if (typeof data.rootSessionId === 'string') sessions.get(data.rootSessionId)?.childUpdate(data);
          } else if (this.flavor.name === 'grok' && typeof data.sessionId === 'string') {
            sessions.get(data.sessionId)?.update(data as unknown as SessionNotification);
          }
        });
      }
    }
    for (const method of ['cursor/ask_question', 'cursor/create_plan', 'cursor/update_todos', 'cursor/task', 'cursor/generate_image',
      'x.ai/ask_user_question', 'x.ai/mcp/elicit', 'x.ai/exit_plan_mode']) {
      for (const name of [method, '_' + method]) {
        app.onRequest(name, identity, ({ params, signal }: { params: unknown; signal: AbortSignal }) => {
          const provider = method.startsWith('cursor/') ? 'cursor' : 'grok';
          const data = obj(params);
          if (this.flavor.name !== provider || !data) return cancelled(provider);
          const sid = str(data.sessionId);
          // Cursor versions that omit sessionId can be routed only when exactly one prompt is live.
          const candidates = sid || provider !== 'cursor' ? [] : [...sessions.values()].filter(s => s.prompting);
          const s = sid ? sessions.get(sid) : candidates.length === 1 ? candidates[0] : undefined;
          return s ? s.extension(method, data, signal) : cancelled(provider);
        });
      }
    }
    const conn = app.connect(stream);
    const proc: Proc = { child, conn, init: undefined as unknown as InitializeResponse, sessions, early, running, gone: false, closed, stderr };
    void closed.then((why) => {
      proc.gone = true;
      conn.close();
      const tail = lastLines(stderr.tail);
      if (!this.ended) this.log('warn', `${why}${tail ? `: ${tail}` : ''}`);
      for (const s of [...sessions.values()]) s.lost(why);
      sessions.clear();
      if (this.proc === proc) this.proc = undefined;
    });

    const fail = async (e: unknown): Promise<never> => {
      // Why it exited, when it did by itself; else it is stopped here.
      const why = await Promise.race([closed, new Promise<string>((r) => setTimeout(() => r(''), 100))]);
      if (!why) child.kill('SIGKILL');
      const tail = lastLines(stderr.tail);
      throw new Error(`${errMsg(e)}${why ? ` (${why})` : ''}${tail ? `: ${tail}` : ''}`);
    };
    try {
      const elicitation = this.o.elicitation !== false;
      const expected = this.o.flavor === undefined
        ? [this.o.command, this.o.id, ...(this.o.args ?? []).filter(x => !x.startsWith('-'))].map(name =>
          flavorFor({ name: name?.replace(/@[0-9][^/]*$/, '') }).name).find(name => name !== 'generic')
        : this.flavor.name;
      const init = await within(
        conn.agent.request<InitializeResponse>('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { ...(this.inspecting ? { auth: { terminal: true } } : {}), ...extensionCapabilities(expected ?? 'generic'), ...(elicitation ? { elicitation: { form: {}, url: {} } } : {}) }, clientInfo: CLIENT_INFO }),
        this.requestTimeoutMs,
        'initialize',
      );
      // Refuse to run a protocol version this adapter does not speak (INVARIANTS HC-1).
      if (init.protocolVersion !== PROTOCOL_VERSION) throw new Error(`the ACP agent speaks protocol version ${init.protocolVersion}; this adapter speaks ${PROTOCOL_VERSION}`);
      if (this.o.authMethod) await within(conn.agent.request('authenticate', { methodId: this.o.authMethod }), this.requestTimeoutMs, 'authenticate');
      proc.init = init;
      this.agentInfo = init.agentInfo;
      if (this.o.flavor === undefined) {
        const reported = flavorFor(init.agentInfo ?? undefined);
        this.flavorPicked = reported.name === 'generic' && expected ? ACP_FLAVORS[expected] ?? reported : reported;
      }
    } catch (e) {
      return fail(e);
    }
    this.proc = proc;
    if (this.ended) {
      void this.stop(proc);
      throw new Error(`ACP agent ${this.id} was disposed`);
    }
    return proc;
  }

  // ---- HarnessAdapter -------------------------------------------------------------

  /** Management probes run without the session's tools or credentials. No user turn is submitted. */
  async inspect(cwd: string, methodId?: string): Promise<AcpInspection> {
    this.inspecting = true;
    let p: Proc;
    try {
      p = await this.connect();
    } catch (error) {
      // fx requires credentials before initialize and therefore cannot advertise
      // its own authentication methods. Reuse the configured executable only.
      const cmd = this.o.command.replace(/\.exe$/i, '').split(/[\\/]/).pop();
      if (cmd !== 'fx' || this.o.args?.[0] !== 'acp' || !/\bfx (?:needs access|login)\b/i.test(errMsg(error))) throw error;
      if (methodId === 'fx-login' && this.o.login) {
        await this.o.login.terminal(['login'], {}, true);
        return this.inspect(cwd);
      }
      return {
        state: 'login', flavor: 'fx', version: 'fx', failure: 'authentication_required',
        features: [], choices: [], commands: [],
        methods: [{ type: 'terminal', id: 'fx-login', name: 'fx login' },
          { type: 'env_var', id: 'fx-env', name: 'Vercel AI Gateway', vars: ['AI_GATEWAY_API_KEY'] }],
      };
    }
    let methods = methodsFrom(p.init.authMethods, this.flavor.name);
    const auggie = this.flavor.name === 'auggie' && !methods.length;
    if (auggie && methodId === 'auggie-login') methods = [{ type: 'terminal', id: methodId, name: 'auggie login' }];
    if (methodId) {
      const method = methods.find(m => m.id === methodId);
      if (!method || !this.o.login) throw new Error('The selected sign-in method is not available.');
      if (method.type === 'terminal') {
        const raw = p.init.authMethods?.find(m => m.id === methodId);
        await this.stop(p);
        await this.o.login.terminal(...signInCommand(this.flavor.name, raw ?? { id: methodId }, this.o.args ?? []));
        p = await this.connect();
        methods = methodsFrom(p.init.authMethods, this.flavor.name);
      } else if (method.type === 'agent') {
        await within(p.conn.agent.request('authenticate', { methodId }), 5 * 60_000, 'authenticate');
      }
    }
    const caps = p.init.agentCapabilities ?? {};
    const features = Object.entries({ resume: caps.loadSession, list: caps.sessionCapabilities?.list,
      close: caps.sessionCapabilities?.close, images: caps.promptCapabilities?.image,
      audio: caps.promptCapabilities?.audio, steer: !!steeringMode(this.flavor, p.init), instructions: caps.sessionCapabilities?.systemPrompt })
      .filter(([, supported]) => supported).map(([key]) => key);
    const info: AcpInspection = { flavor: this.flavor.name, version: (await this.probe()).version, methods, features,
      state: 'ready', choices: [], commands: [] };
    try {
      const session = await this.requestNew(p, { cwd, mcpServers: [] }, true);
      info.choices = acpChoices(session);
      for (const event of p.early.get(session.sessionId) ?? []) {
        const u = event.update;
        if (u.sessionUpdate === 'available_commands_update') info.commands = u.availableCommands.map(c => ({ name: c.name, description: c.description }));
        if (u.sessionUpdate === 'config_option_update') info.choices = acpChoices(u);
      }
      this.seen = {
        modes: info.choices.find(c => c.kind === 'mode')?.options.map(o => o.value),
        effort: offersEffort(this.flavor.name, info.choices),
        commands: info.commands,
      };
      if (caps.sessionCapabilities?.close)
        await within(p.conn.agent.request('session/close', { sessionId: session.sessionId }), 3000, 'session/close').catch(() => {});
      p.early.delete(session.sessionId);
    } catch (e) {
      const err = promptFailure(e);
      const config = this.flavor.name === 'goose' && /failed to resolve provider and model|configuration value not found: GOOSE_(?:PROVIDER|MODEL)/i.test(str(obj(e)?.data) ?? err.message);
      info.state = config || err.code === 'authentication_required' || /(?:sign.?in|login|authorize|unauthenticated|no.+api.?key)/i.test(err.message) ? 'login' : 'failed';
      info.failure = config ? 'provider_configuration_required' : err.code;
      if (auggie && info.state === 'login' && !info.methods.length) info.methods.push({ type: 'terminal', id: 'auggie-login', name: 'auggie login' });
    }
    return info;
  }

  async listNativeSessions(cwd: string, cursor?: string) {
    const p = await this.connect();
    if (!p.init.agentCapabilities?.sessionCapabilities?.list) throw new Error('The agent does not support session/list.');
    const result = await within(p.conn.agent.request<{ sessions: unknown[]; nextCursor?: string }>('session/list', { cwd, ...(cursor ? { cursor } : {}) }), this.requestTimeoutMs, 'session/list');
    return {
      sessions: (result.sessions ?? []).flatMap(row => {
        const s = obj(row);
        if (!s || typeof s.sessionId !== 'string') return [];
        return [{ id: s.sessionId, title: str(s.title), cwd: str(s.cwd) ?? cwd, updatedAt: str(s.updatedAt) }];
      }),
      nextCursor: str(result.nextCursor),
    };
  }

  async probe(): Promise<{ version: string; caps: HarnessCaps }> {
    const p = await this.connect();
    const a = p.init.agentCapabilities ?? {};
    return {
      version: p.init.agentInfo?.version ? `${p.init.agentInfo.name} ${p.init.agentInfo.version}` : (p.init.agentInfo?.name ?? 'unknown'),
      caps: {
        steer: steeringMode(this.flavor, p.init) ? 'native' : 'none',
        interrupt: true,
        approvals: true,
        questions: this.o.elicitation !== false,
        tokenDeltas: true,
        cancelQueued: false,
        injectWithoutTurn: false,
        resume: a.loadSession === true,
        // Each turn's `run.model` goes to the agent's model config option (`session/set_config_option`, `applyModel`).
        switchModelMidSession: true,
        switchProfileMidSession: true,
        switchEffortMidSession: this.seen.effort === true,
      },
    };
  }

  async open(args: HarnessOpenArgs): Promise<HarnessSession> {
    // One process serves every session (sessionEnv 'own-process'): a session's own env needs its own (INVARIANTS HC-2).
    if (args.env && Object.keys(args.env).length)
      throw new Error('the ACP agent process serves every session of this instance: a session with its own env runs on a process of its own (ownProcess)');
    // Feature `session.create.settings`: a session's own settings and variables reach an ACP agent only through its terminal UI
    // (agy's `--settings`); here they are left out and said, never a failed open (a saved default may carry them to every session).
    const skipped = [...Object.keys(args.run.settings ?? {}), ...Object.keys(args.run.env ?? {})];
    const s = await this.openSession(args);
    if (skipped.length && s instanceof AcpSession)
      s.notice('other', `this session's own settings and variables (${skipped.join(', ')}) are not applied: the ACP agent process serves every session of this instance, so they apply only when the session runs in a terminal tab (pane)`);
    return s;
  }

  private async openSession(args: HarnessOpenArgs): Promise<HarnessSession> {
    const p = await this.connect();
    const caps = p.init.agentCapabilities ?? {};
    const mcpServers = this.mcpServers(args, caps.mcpCapabilities ?? {});
    let systemPrompt: { mode: 'append'; content: { type: 'text'; text: string }[] } | undefined;
    let systemPromptMeta: { antigravity: { systemPrompt: { append: string } } } | undefined;
    let promptInstructions: string | undefined;
    if (args.instructions) {
      const agyAppend =
        (caps as { _meta?: { antigravity?: { systemPrompt?: { append?: unknown } } } })._meta?.antigravity?.systemPrompt?.append === true;
      if (caps.sessionCapabilities?.systemPrompt) {
        systemPrompt = { mode: 'append', content: [{ type: 'text', text: args.instructions }] };
      } else if (agyAppend) {
        systemPromptMeta = { antigravity: { systemPrompt: { append: args.instructions } } };
      } else if (this.o.instructionFallback === 'prompt' && !args.isolatedPosture) {
        promptInstructions = args.instructions;
      } else {
        throw new Error("the ACP agent does not take instructions (it advertises no sessionCapabilities.systemPrompt); remove the agent's instructions or use another harness");
      }
    }
    const common = {
      cwd: args.cwd,
      mcpServers,
      ...(systemPrompt ? { systemPrompt } : {}),
      ...(systemPromptMeta ? { _meta: systemPromptMeta } : {}),
    };
    const link = this.link(p, common);
    if (promptInstructions) link.promptInstructions = promptInstructions;

    if (args.resume) {
      // The agent still runs a prompt of that session (it would not stop it): loading it now would give
      // the next turn what that prompt streams, beside a second prompt. Loaded once it answers, else a new one.
      const busy = caps.loadSession ? await this.stillRunning(p, args.resume, link.cancelTimeoutMs) : undefined;
      if (args.importHistory && (busy || !caps.loadSession || p.sessions.has(args.resume))) {
        throw new Error('This native conversation is unavailable for import or already open.');
      }
      if (busy) {
        const s = await this.newSession(p, link, common, args.run);
        s.notice('continuity', `could not resume ACP session ${args.resume} (the agent goes on with the prompt of turn ${busy.turnId} after session/cancel: no answer to it within ${link.cancelTimeoutMs}ms); started a new one`);
        return s;
      }
      if (caps.loadSession) {
        const s = new AcpSession(link, args.resume, args.run);
        if (args.importHistory) s.beginImport();
        try {
          s.setup(await this.load(p, s, common));
          s.bound();
          return s;
        } catch (e) {
          if (args.importHistory || e instanceof Timeout || p.gone) throw e;
          const s2 = await this.newSession(p, link, common, args.run);
          s2.notice('continuity', `could not resume ACP session ${args.resume} (${errMsg(e)}); started a new one`);
          return s2;
        }
      }
      const s = await this.newSession(p, link, common, args.run);
      s.notice('continuity', `the ACP agent cannot load sessions (no loadSession capability): session ${args.resume} not resumed, started a new one`);
      return s;
    }
    return this.newSession(p, link, common, args.run);
  }

  /**
   * Wait, at most `ms`, for the agent to answer the prompt it still runs for session `id` with no
   * session holding it (`Proc.running`); the agent's process ending ends the wait. The prompt, when
   * it is still unanswered.
   */
  private async stillRunning(p: Proc, id: string, ms: number): Promise<AcpPrompt | undefined> {
    const r = p.running.get(id);
    if (!r) return undefined;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
      timer.unref?.();
    });
    const answered = await Promise.race([r.answered.then(() => true, () => true), p.closed.then(() => true), late]);
    clearTimeout(timer);
    if (answered) return undefined;
    this.log('info', `acp session ${id}: the agent still runs the prompt of turn ${r.turnId} ${ms}ms after it was opened again; starting a new session`);
    return r;
  }

  private async newSession(p: Proc, link: AcpLink, common: Record<string, unknown>, openRun?: HarnessOpenArgs['run']): Promise<AcpSession> {
    const r = await this.requestNew(p, common);
    const s = new AcpSession(link, r.sessionId, openRun);
    this.register(p, s);
    s.setup(r);
    s.bound();
    return s;
  }

  private async requestNew(p: Proc, common: Record<string, unknown>, probe = false): Promise<NewSessionResponse> {
    const session = (await within(p.conn.agent.request('session/new', common as never), this.requestTimeoutMs, 'session/new')) as NewSessionResponse;
    const value = this.o.executionEnvironment;
    if (!value || probe) return session;
    const setting = acpChoices(session).find(c => c.kind === 'execution');
    if (setting?.current === value) return session;
    try {
      if (!setting?.options.some(o => o.value === value)) throw new Error('The configured execution environment is unavailable.');
      const updated = await within(p.conn.agent.request<Pick<NewSessionResponse, 'configOptions'>>('session/set_config_option', {
        sessionId: session.sessionId, configId: setting.id, value,
      }), this.requestTimeoutMs, 'session/set_config_option');
      const reported = acpChoices(updated).find(c => c.kind === 'execution')?.current;
      if (reported && reported !== value) throw new Error('The agent selected a different execution environment.');
      return updated?.configOptions ? { ...session, configOptions: updated.configOptions } : session;
    } catch (error) {
      if (p.init.agentCapabilities?.sessionCapabilities?.close)
        await within(p.conn.agent.request('session/close', { sessionId: session.sessionId }), 3000, 'session/close').catch(() => {});
      p.early.delete(session.sessionId);
      throw error;
    }
  }

  /** `session/load` of `s`'s id; `s` is registered before the request (the replay arrives before the answer and is collected only on first import), and not after a failure. */
  private async load(p: Proc, s: AcpSession, common: Record<string, unknown>): Promise<LoadSessionResponse> {
    const id = s.sessionId;
    this.register(p, s);
    try {
      return ((await within(p.conn.agent.request('session/load', { ...common, sessionId: id } as never), this.requestTimeoutMs, 'session/load')) ?? {}) as LoadSessionResponse;
    } catch (e) {
      if (p.sessions.get(id) === s) p.sessions.delete(id);
      throw e;
    }
  }

  private register(p: Proc, s: AcpSession): void {
    const old = p.sessions.get(s.sessionId);
    if (old && old !== s) old.lost('replaced by a newer open of the same ACP session');
    p.sessions.set(s.sessionId, s);
    const early = p.early.get(s.sessionId);
    p.early.delete(s.sessionId);
    for (const n of early ?? []) s.update(n);
  }

  /** The host's MCP endpoint as the agent takes it (`mcp`). */
  private mcpServers(args: HarnessOpenArgs, mcpCaps: { http?: boolean; sse?: boolean }): McpServer[] {
    const m = args.mcp;
    if (!m) return [];
    const name = this.o.mcpServerName ?? 'agents-io';
    const way = this.o.mcp ?? (mcpCaps.http ? 'http' : 'stdio-bridge');
    if (way === 'http') {
      if (!mcpCaps.http) throw new Error('the ACP agent does not take http MCP servers (no mcpCapabilities.http); set mcp: "stdio-bridge"');
      return [{ type: 'http', name, url: m.url, headers: [{ name: 'Authorization', value: `Bearer ${m.token}` }] }];
    }
    const useNode = typeof (process.versions as Record<string, string | undefined>).bun === 'string' || process.argv[1]?.startsWith('/$bunfs/') === true;
    // The token goes in the bridge's environment, never on a command line.
    return [
      {
        name,
        command: useNode ? 'node' : process.execPath,
        args: ['--input-type=module', '-e', MCP_STDIO_BRIDGE_SOURCE],
        env: [{ name: 'AIO_MCP_URL', value: m.url }, { name: 'AIO_MCP_TOKEN', value: m.token }],
      },
    ];
  }

  private link(p: Proc, common: Record<string, unknown>): AcpLink {
    const self = this;
    const a = p.init.agentCapabilities ?? {};
    return {
      request: <T>(method: string, params: unknown, ms?: number) => within(p.conn.agent.request(method, params) as Promise<T>, ms ?? this.requestTimeoutMs, method),
      prompt: (params) => p.conn.agent.request('session/prompt', params as never) as Promise<PromptResponse>,
      notify: (method, params) => p.conn.agent.notify(method, params),
      // The process exited, or its output ended before the exit was seen.
      get gone() {
        return p.gone || p.conn.signal.aborted;
      },
      get flavor() {
        return withDefaults(self.flavor);
      },
      ...(this.o.blobs ? { blobs: this.o.blobs } : {}),
      ...(p.init.agentInfo?.version ? { agentVersion: p.init.agentInfo.version } : {}),
      steering: steeringMode(this.flavor, p.init),
      support: a.promptCapabilities ?? {},
      closes: !!a.sessionCapabilities?.close,
      loads: a.loadSession === true,
      open: async (s, how) => {
        if (how === 'load') return this.load(p, s, common);
        const r = await this.requestNew(p, common);
        s.rebind(r.sessionId);
        this.register(p, s);
        return r;
      },
      cancelTimeoutMs: this.o.cancelTimeoutMs ?? 15_000,
      profiles: this.o.profiles ?? {},
      planMode: this.o.planMode,
      learned: (o) => {
        this.seen = { ...this.seen, ...o };
      },
      forget: (s, prompt) => {
        const id = s.sessionId;
        if (p.sessions.get(id) === s) p.sessions.delete(id);
        if (!prompt) return;
        p.running.set(id, prompt);
        const done = () => {
          if (p.running.get(id) === prompt) p.running.delete(id);
        };
        void prompt.answered.then(done, done);
      },
      log: (level, msg) => this.log(level, msg),
    };
  }

  /** End the agent process now: its sessions end, a running turn as ambiguous. Final: nothing starts it again. */
  async dispose(): Promise<void> {
    this.ended = true;
    const p = this.proc ?? (await this.starting?.catch(() => undefined));
    if (p) await this.stop(p);
  }

  private async stop(p: Proc): Promise<void> {
    if (p.gone) return;
    const grace = this.o.shutdownGraceMs ?? 1_000;
    const exited = (ms: number) => Promise.race([p.closed.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms).unref?.())]);
    p.child.stdin?.end();
    if (await exited(grace)) return;
    p.child.kill('SIGTERM');
    if (await exited(grace)) return;
    p.child.kill('SIGKILL');
    await exited(grace);
  }

  /** The agent as it named itself in `initialize` (after the first `probe` or `open`). */
  get agent(): { name?: string; title?: string | null; version?: string } | undefined {
    return this.agentInfo ?? undefined;
  }
}
