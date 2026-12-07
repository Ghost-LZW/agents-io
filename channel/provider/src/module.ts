import { Type } from '@sinclair/typebox';
import type { ChannelModule } from '@agents-io/protocol';
import { ProviderChannel } from './adapter.js';
import type { ProviderBackoffOptions, ProviderMode } from './runner.js';

/*
 * The `provider` channel type (`{ "type": "provider", "mode": "daemon" | "poll", ... }`):
 * hosts custom event-source providers in any language with durable cursor/state,
 * deduplication, crash backoff, credential hygiene, and machine placement declaration.
 */

export type ProviderChannelEntry = {
  type: 'provider';
  mode: ProviderMode;
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  secretRefs?: Record<string, string>;
  intervalMs?: number;
  timeoutMs?: number;
  backoff?: ProviderBackoffOptions;
  stabilityThresholdMs?: number;
  shutdownGraceMs?: number;
  dedupTtlMs?: number;
  machine?: string;
  config?: unknown;
};

/** A command-line flag naming a secret (`--token`, `--api-key=`): the next argument (or its value) is one. */
const SECRET_FLAG = /^--?[\w-]*(secret|password|passwd|token|api[-_]?key|credential|auth)[\w-]*$/i;

export const providerChannelModule: ChannelModule<ProviderChannelEntry> = {
  type: 'provider',
  ids: ['provider'],
  entry: {
    mode: Type.Union([Type.Literal('daemon'), Type.Literal('poll')]),
    command: Type.String({ minLength: 1 }),
    args: Type.Optional(Type.Array(Type.String())),
    cwd: Type.Optional(Type.String()),
    /** Child environment variables: every value is a credential (write `"env:NAME"`). */
    env: Type.Optional(Type.Record(Type.String(), Type.String(), { 'x-credential': true })),
    /** Maps child environment variable names to host `process.env` variable names. */
    secretRefs: Type.Optional(Type.Record(Type.String(), Type.String({ minLength: 1 }))),
    intervalMs: Type.Optional(Type.Number({ minimum: 10 })),
    timeoutMs: Type.Optional(Type.Number({ minimum: 100 })),
    backoff: Type.Optional(
      Type.Object({
        initialMs: Type.Optional(Type.Number({ minimum: 1 })),
        maxMs: Type.Optional(Type.Number({ minimum: 1 })),
        factor: Type.Optional(Type.Number({ minimum: 1 })),
      }),
    ),
    stabilityThresholdMs: Type.Optional(Type.Number({ minimum: 0 })),
    shutdownGraceMs: Type.Optional(Type.Number({ minimum: 0 })),
    dedupTtlMs: Type.Optional(Type.Number({ minimum: 0 })),
    /** Execution machine declaration (default `'local'`). Non-local defers execution to remote node runtime. */
    machine: Type.Optional(Type.String({ minLength: 1 })),
    config: Type.Optional(Type.Unknown()),
  },

  isCredential(path, entry) {
    if (path[0] === 'env') return true;
    if (path[0] !== 'args' || path.length !== 2) return false;
    const args: unknown[] = Array.isArray(entry.args) ? entry.args : [];
    const i = Number(path[1]);
    const prev = args[i - 1];
    const self = args[i];
    if (typeof prev === 'string' && SECRET_FLAG.test(prev)) return true;
    return typeof self === 'string' && self.includes('=') && SECRET_FLAG.test(self.slice(0, self.indexOf('=')));
  },

  credentialHint(path) {
    if (path[0] === 'args') {
      return 'a secret on the provider command line is visible to other local users (ps); pass it via "env" ("env": { "NAME": "env:NAME" }) or "secretRefs"';
    }
    return undefined;
  },

  implicitEnv(entry) {
    return entry.secretRefs ? Object.values(entry.secretRefs) : [];
  },

  resolve(entry, ctx) {
    if (
      entry.backoff?.initialMs !== undefined &&
      entry.backoff?.maxMs !== undefined &&
      entry.backoff.initialMs > entry.backoff.maxMs
    ) {
      ctx.fail(`${ctx.where}: backoff.initialMs must be <= backoff.maxMs`);
    }
    return {
      ...entry,
      machine: entry.machine ?? 'local',
      ...(entry.cwd ? { cwd: ctx.path(entry.cwd) } : {}),
      ...(entry.env ? { env: ctx.substitute(entry.env, 'provider.env') as Record<string, string> } : {}),
      ...(entry.config !== undefined ? { config: ctx.substitute(entry.config, 'provider.config') } : {}),
    };
  },

  create(entry, init) {
    const reportState = init.onState;
    const adapter = new ProviderChannel({
      account: entry.account,
      mode: entry.mode,
      command: entry.command,
      args: entry.args,
      cwd: entry.cwd,
      env: entry.env,
      secretRefs: entry.secretRefs,
      // `ChannelModule.resolve` has already substituted `env:NAME` references in `entry.env`.
      resolveEnvRefs: false,
      intervalMs: entry.intervalMs,
      timeoutMs: entry.timeoutMs,
      backoff: entry.backoff,
      stabilityThresholdMs: entry.stabilityThresholdMs,
      shutdownGraceMs: entry.shutdownGraceMs,
      dedupTtlMs: entry.dedupTtlMs,
      machine: entry.machine ?? 'local',
      stateDir: init.stateDir || undefined,
      onStatus(s) {
        reportState({
          connected: s.state === 'running' || s.state === 'remote_deferred',
          ...(s.lastError !== undefined ? { error: s.lastError } : {}),
        });
      },
    });
    return {
      adapter,
      config: entry.config,
      close: () => adapter.close(),
    };
  },
};
