import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import {
  FrameDecoder,
  InboundEnvelope,
  PROTOCOL_VERSION,
  check,
  encodeFrame,
  errors,
  normalizeSourceKind,
  parseInputSource,
  type ChannelContext,
  type EmitResult,
  type InputSource,
} from '@agents-io/protocol';
import type { ProviderStateUpdate, ProviderStore } from './store.js';

export type ProviderMode = 'daemon' | 'poll';

export type ProviderStatusKind =
  | 'idle'
  | 'running'
  | 'restarting'
  | 'failed'
  | 'stopped'
  | 'remote_deferred';

export interface ProviderBackoffOptions {
  /** Initial restart delay in ms (default 500). */
  initialMs?: number;
  /** Maximum restart delay in ms (default 30_000). */
  maxMs?: number;
  /** Exponential growth multiplier (default 2). */
  factor?: number;
}

export interface ProviderStatus {
  providerId: string;
  mode: ProviderMode;
  machine: string;
  state: ProviderStatusKind;
  restartCount: number;
  lastError?: string;
  lastPollAt?: number;
  lastEventAt?: number;
  startedAt?: number;
  pid?: number;
}

export interface ProviderRunnerOptions {
  providerId: string;
  mode: ProviderMode;
  command: string;
  args?: string[];
  cwd?: string;
  /** Environment variables injected ONLY into the child process (treated as sensitive). */
  env?: Record<string, string>;
  /** Maps child env var names to host `process.env` variable names (resolved at spawn time). */
  secretRefs?: Record<string, string>;
  /**
   * When true (default), `"env:NAME"` values in `env` are resolved from `process.env` at spawn time.
   * Set false when `ChannelModule.resolve` has already substituted `env`.
   */
  resolveEnvRefs?: boolean;
  /** Poll interval in ms (poll mode, default 60_000). */
  intervalMs?: number;
  /** Per-poll execution timeout in ms (poll mode, default 30_000). */
  timeoutMs?: number;
  /** Exponential backoff settings for daemon restarts. */
  backoff?: ProviderBackoffOptions;
  /** Uptime threshold in ms after which daemon restart backoff resets (default 10_000). */
  stabilityThresholdMs?: number;
  /** Grace window in ms between SIGTERM and SIGKILL (default 2_000). */
  shutdownGraceMs?: number;
  /** Target execution machine (default `'local'`). */
  machine?: string;
  /** Durable cursor/state and dedup store. */
  store: ProviderStore;
  /** Optional listener notified whenever status changes. */
  onStatus?: (status: ProviderStatus) => void;
  /** Optional random source `[0, 1)` for deterministic backoff jitter in tests. */
  random?: () => number;
}

const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_BACKOFF_INITIAL_MS = 500;
const DEFAULT_BACKOFF_MAX_MS = 30_000;
const DEFAULT_BACKOFF_FACTOR = 2;
const DEFAULT_STABILITY_THRESHOLD_MS = 10_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 2_000;

type SpawnedChild = ChildProcessByStdio<Writable, Readable, Readable>;

/** Redacts resolved secret values from log messages, stderr lines, and error strings. */
export class SecretRedactor {
  private readonly secrets: readonly string[];

  constructor(secretValues: Iterable<string>) {
    const unique = new Set<string>();
    for (const val of secretValues) {
      if (typeof val === 'string' && val.length > 0) {
        unique.add(val);
      }
    }
    // Sort longest first so shorter substrings do not partially mask longer secrets.
    this.secrets = [...unique].sort((a, b) => b.length - a.length);
  }

  redact(text: string): string {
    if (this.secrets.length === 0 || text.length === 0) return text;
    let out = text;
    for (const secret of this.secrets) {
      if (out.includes(secret)) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
    return out;
  }

  redactUnknown(value: unknown, depth = 0): unknown {
    if (this.secrets.length === 0 || depth > 6) return value;
    if (typeof value === 'string') return this.redact(value);
    if (Array.isArray(value)) return value.map((v) => this.redactUnknown(v, depth + 1));
    if (isObject(value)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        out[k] = this.redactUnknown(v, depth + 1);
      }
      return out;
    }
    return value;
  }
}

export function computeBackoffDelay(
  attempt: number,
  backoff: ProviderBackoffOptions = {},
  random: () => number = Math.random,
): number {
  const initialMs = Math.max(1, backoff.initialMs ?? DEFAULT_BACKOFF_INITIAL_MS);
  const maxMs = Math.max(initialMs, backoff.maxMs ?? DEFAULT_BACKOFF_MAX_MS);
  const factor = Math.max(1, backoff.factor ?? DEFAULT_BACKOFF_FACTOR);
  const raw = Math.min(maxMs, initialMs * Math.pow(factor, Math.max(0, attempt)));
  // Apply +/-20% jitter bounded within [1, maxMs].
  const jitter = 0.8 + Math.min(1, Math.max(0, random())) * 0.4;
  return Math.max(1, Math.min(maxMs, Math.round(raw * jitter)));
}

export function normalizeProviderEnvelope(
  raw: unknown,
  providerId: string,
): { ok: true; envelope: InboundEnvelope } | { ok: false; errors: string[] } {
  if (!isObject(raw)) {
    return { ok: false, errors: ['/: envelope must be an object'] };
  }
  const rawSender = isObject(raw.sender) ? raw.sender : undefined;
  const rawSource = isObject(raw.source) ? raw.source : undefined;
  const parsedSource = rawSource ? parseInputSource(rawSource) : undefined;
  const sourceKind =
    rawSource && rawSource.kind !== undefined
      ? normalizeSourceKind(rawSource.kind)
      : 'extension_event';

  const source: InputSource = {
    ...(parsedSource ?? { kind: 'extension_event' }),
    kind: sourceKind,
    provider: providerId,
    channel: {
      id: 'provider',
      kind: 'provider',
      name: providerId,
    },
  };

  const context: Record<string, string | number | boolean> = {};
  if (isObject(raw.context)) {
    for (const [k, v] of Object.entries(raw.context)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        context[k] = v;
      }
    }
  }
  context.provider = providerId;

  const candidate: Record<string, unknown> = {
    ...raw,
    v: PROTOCOL_VERSION,
    channel: 'provider',
    account: providerId,
    sender: rawSender
      ? {
          ...rawSender,
          evidence: rawSender.evidence ?? 'none',
        }
      : raw.sender,
    replyRoute: raw.replyRoute === undefined ? null : raw.replyRoute,
    source,
    context,
  };

  if (!check(InboundEnvelope, candidate)) {
    return { ok: false, errors: errors(InboundEnvelope, candidate) };
  }
  return { ok: true, envelope: candidate };
}

type EmitOutcome =
  | { status: 'accepted'; result: EmitResult }
  | { status: 'deduplicated' }
  | { status: 'permanent'; result: EmitResult }
  | { status: 'invalid'; errors: string[] }
  | { status: 'transient_error'; error: string };

/**
 * Manages execution of a single custom event-source provider in either `daemon` or `poll` mode.
 */
export class ProviderRunner {
  private readonly providerId: string;
  private readonly mode: ProviderMode;
  private readonly command: string;
  private readonly args: string[];
  private readonly cwd?: string;
  private readonly env?: Record<string, string>;
  private readonly secretRefs?: Record<string, string>;
  private readonly resolveEnvRefs: boolean;
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  private readonly backoff: ProviderBackoffOptions;
  private readonly stabilityThresholdMs: number;
  private readonly shutdownGraceMs: number;
  private readonly machine: string;
  private readonly store: ProviderStore;
  private readonly onStatus?: (status: ProviderStatus) => void;
  private readonly random: () => number;

  private readonly stopper = new AbortController();
  private activeChild: SpawnedChild | undefined;
  private pollInFlight: Promise<void> | undefined;
  private currentStatus: ProviderStatus;

  constructor(opts: ProviderRunnerOptions) {
    this.providerId = opts.providerId;
    this.mode = opts.mode;
    this.command = opts.command;
    this.args = opts.args ?? [];
    this.cwd = opts.cwd;
    this.env = opts.env;
    this.secretRefs = opts.secretRefs;
    this.resolveEnvRefs = opts.resolveEnvRefs ?? true;
    this.intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.backoff = opts.backoff ?? {};
    this.stabilityThresholdMs = opts.stabilityThresholdMs ?? DEFAULT_STABILITY_THRESHOLD_MS;
    this.shutdownGraceMs = opts.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
    this.machine = opts.machine ?? 'local';
    this.store = opts.store;
    this.onStatus = opts.onStatus;
    this.random = opts.random ?? Math.random;

    this.currentStatus = {
      providerId: this.providerId,
      mode: this.mode,
      machine: this.machine,
      state: this.machine === 'local' ? 'idle' : 'remote_deferred',
      restartCount: 0,
    };
  }

  /** Returns a shallow snapshot of the provider's live health & status (never contains credentials). */
  status(): ProviderStatus {
    return { ...this.currentStatus };
  }

  /** Run until `ctx.signal` aborts or `stop()` is called. */
  async run(ctx: ChannelContext): Promise<void> {
    const signal = AbortSignal.any([ctx.signal, this.stopper.signal]);

    if (this.machine !== 'local') {
      this.updateStatus({ state: 'remote_deferred', pid: undefined });
      ctx.log(
        'info',
        `provider ${this.providerId} execution deferred to remote node runtime on machine ${this.machine}`,
        { providerId: this.providerId, machine: this.machine, status: 'remote_deferred' },
      );
      await waitForAbort(signal);
      return;
    }

    this.store.pruneDedup(this.providerId);

    if (this.mode === 'daemon') {
      await this.runDaemonLoop(ctx, signal);
    } else {
      await this.runPollLoop(ctx, signal);
    }
  }

  /** Stop the runner cleanly (SIGTERM -> SIGKILL grace timeout). Safe to call multiple times. */
  async stop(): Promise<void> {
    this.stopper.abort();
    const child = this.activeChild;
    if (child) {
      await terminateChild(child, this.shutdownGraceMs);
    }
    if (this.pollInFlight) {
      await this.pollInFlight;
    }
    if (this.machine === 'local') {
      this.updateStatus({ state: 'stopped', pid: undefined });
    }
  }

  /**
   * Manually trigger a poll cycle (poll mode only) while honoring overlap protection.
   * Returns `false` if a poll is already in flight or the runner is stopped.
   */
  async triggerPoll(ctx: ChannelContext, signal: AbortSignal = this.stopper.signal): Promise<boolean> {
    if (this.mode !== 'poll' || this.machine !== 'local' || signal.aborted) return false;
    if (this.pollInFlight) return false;
    const p = this.executeSinglePoll(ctx, signal).finally(() => {
      if (this.pollInFlight === p) this.pollInFlight = undefined;
    });
    this.pollInFlight = p;
    await p;
    return true;
  }

  // ---- daemon mode --------------------------------------------------------

  private async runDaemonLoop(ctx: ChannelContext, signal: AbortSignal): Promise<void> {
    let attempt = 0;
    const aborted = waitForAbort(signal).then(() => 'abort' as const);

    while (!signal.aborted) {
      const stateRec = this.store.getState(this.providerId);
      let childEnv: NodeJS.ProcessEnv;
      let redactor: SecretRedactor;
      try {
        ({ childEnv, redactor } = this.buildChildEnv(stateRec.cursor, ctx.log));
      } catch (err) {
        const msg = errMsg(err);
        this.updateStatus({ state: 'failed', lastError: msg, pid: undefined });
        ctx.log('error', `provider ${this.providerId} environment setup failed: ${msg}`);
        return;
      }

      const spawned = await this.spawnProcess(childEnv);
      if (!spawned.ok) {
        const msg = redactor.redact(errMsg(spawned.error));
        if (isFatalSpawnError(spawned.error)) {
          this.updateStatus({ state: 'failed', lastError: msg, pid: undefined });
          ctx.log('error', `provider ${this.providerId} failed to spawn: ${msg}`);
          return;
        }
        const wait = computeBackoffDelay(attempt++, this.backoff, this.random);
        this.updateStatus({
          state: 'restarting',
          restartCount: this.currentStatus.restartCount + 1,
          lastError: msg,
          pid: undefined,
        });
        ctx.log('warn', `provider ${this.providerId} spawn failed: ${msg}; retrying in ${wait}ms`);
        await sleep(wait, signal);
        continue;
      }

      const { child, closed } = spawned;
      this.activeChild = child;
      const spawnedAt = Date.now();
      this.updateStatus({
        state: 'running',
        startedAt: spawnedAt,
        pid: child.pid,
        lastError: undefined,
      });

      const writeFrame = (frame: unknown): void => {
        if (child.stdin.destroyed || !child.stdin.writable) return;
        try {
          child.stdin.write(encodeFrame(frame));
        } catch {
          // Child closed stdin; exit handler drives restart.
        }
      };
      child.stdin.on('error', () => {});

      let frameQueue = Promise.resolve();
      const enqueue = (fn: () => Promise<void>) => {
        frameQueue = frameQueue.then(fn, fn);
      };

      const decoder = new FrameDecoder((line, err) => {
        ctx.log('warn', `provider ${this.providerId} dropped malformed JSONL line`, {
          line: redactor.redact(line.slice(0, 200)),
          error: redactor.redact(errMsg(err)),
        });
      });

      const handleDecoded = (frame: unknown) => {
        enqueue(() => this.handleDaemonFrame(frame, ctx, redactor, writeFrame, child, signal));
      };

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        for (const frame of decoder.push(chunk)) {
          handleDecoded(frame);
        }
      });
      child.stdout.on('end', () => {
        for (const frame of decoder.push('\n')) {
          handleDecoded(frame);
        }
      });

      attachStderrLogger(child.stderr, this.providerId, redactor, ctx.log);

      const outcome = await Promise.race([
        closed.then((exit) => ({ kind: 'exit' as const, exit })),
        aborted.then(() => ({ kind: 'abort' as const })),
      ]);

      if (outcome.kind === 'abort') {
        await terminateChild(child, this.shutdownGraceMs);
        await closed;
        await frameQueue;
        if (this.activeChild === child) this.activeChild = undefined;
        this.updateStatus({ state: 'stopped', pid: undefined });
        return;
      }

      // Drain any frames emitted just before exit.
      await frameQueue;
      if (this.activeChild === child) this.activeChild = undefined;

      if (signal.aborted) {
        this.updateStatus({ state: 'stopped', pid: undefined });
        return;
      }

      const uptimeMs = Date.now() - spawnedAt;
      if (uptimeMs >= this.stabilityThresholdMs) {
        attempt = 0;
      }

      const reason = formatExitReason(outcome.exit.code, outcome.exit.signal);
      const wait = computeBackoffDelay(attempt++, this.backoff, this.random);
      const errorText = redactor.redact(`daemon process ${reason}`);

      this.updateStatus({
        state: 'restarting',
        restartCount: this.currentStatus.restartCount + 1,
        lastError: errorText,
        pid: undefined,
      });
      ctx.log('warn', `provider ${this.providerId} ${errorText}; restarting in ${wait}ms`);
      await sleep(wait, signal);
    }

    this.updateStatus({ state: 'stopped', pid: undefined });
  }

  private async handleDaemonFrame(
    raw: unknown,
    ctx: ChannelContext,
    redactor: SecretRedactor,
    writeFrame: (frame: unknown) => void,
    child: SpawnedChild,
    signal: AbortSignal,
  ): Promise<void> {
    if (!isObject(raw)) {
      ctx.log('warn', `provider ${this.providerId} dropped non-object frame`);
      return;
    }

    const type = typeof raw.type === 'string' ? raw.type : undefined;

    if (type === 'state.get') {
      const id = typeof raw.id === 'string' ? raw.id : undefined;
      if (!id) return;
      const rec = this.store.getState(this.providerId);
      writeFrame({
        v: PROTOCOL_VERSION,
        type: 'result',
        id,
        ok: true,
        value: rec,
        cursor: rec.cursor,
        state: rec.state,
      });
      return;
    }

    if (type === 'state.set' || type === 'state') {
      const update = extractStateUpdate(raw);
      const rec = this.store.setState(this.providerId, update);
      if (typeof raw.id === 'string') {
        writeFrame({
          v: PROTOCOL_VERSION,
          type: 'result',
          id: raw.id,
          ok: true,
          value: rec,
          cursor: rec.cursor,
          state: rec.state,
        });
      }
      return;
    }

    if (type === 'log') {
      const level = normalizeLogLevel(raw.level);
      const msg = redactor.redact(typeof raw.msg === 'string' ? raw.msg : String(raw.msg ?? ''));
      const data = raw.data !== undefined ? redactor.redactUnknown(raw.data) : undefined;
      ctx.log(level, msg, data);
      if (level === 'fatal') {
        child.kill('SIGTERM');
      }
      return;
    }

    if (type === 'inbound') {
      const id = typeof raw.id === 'string' ? raw.id : undefined;
      const dedupKey = typeof raw.dedupKey === 'string' ? raw.dedupKey : undefined;
      if (id) {
        const outcome = await this.processInbound(raw.envelope, dedupKey, ctx, redactor);
        sendInboundResult(writeFrame, id, outcome);
        return;
      }
      // Fire-and-forget inbound frame without an ack id: retry transient IN-7 refusals
      // (e.g. `gateway starting`) with bounded abortable backoff so the message is not lost.
      await this.processInboundWithRetry(raw.envelope, dedupKey, ctx, redactor, signal);
      return;
    }

    // Bare InboundEnvelope frame (no `type` field, no ack id): retry transient IN-7 refusals
    // (e.g. `gateway starting`) with bounded abortable backoff so the first message is not lost.
    if (type === undefined && isBareEnvelopeCandidate(raw)) {
      await this.processInboundWithRetry(raw, undefined, ctx, redactor, signal);
      return;
    }

    ctx.log('debug', `provider ${this.providerId} ignored unknown frame type ${String(type)}`);
  }

  // ---- poll mode ----------------------------------------------------------

  private async runPollLoop(ctx: ChannelContext, signal: AbortSignal): Promise<void> {
    this.updateStatus({ state: 'running', startedAt: Date.now() });

    const kickPoll = () => {
      if (signal.aborted) return;
      if (this.pollInFlight) {
        ctx.log('debug', `provider ${this.providerId} skipping overlapping poll tick`);
        return;
      }
      const p = this.executeSinglePoll(ctx, signal).finally(() => {
        if (this.pollInFlight === p) this.pollInFlight = undefined;
      });
      this.pollInFlight = p;
    };

    // Run immediately on start, then on interval with overlap protection.
    kickPoll();
    const timer = setInterval(kickPoll, this.intervalMs);

    await waitForAbort(signal);
    clearInterval(timer);

    const child = this.activeChild;
    if (child) {
      await terminateChild(child, this.shutdownGraceMs);
    }
    if (this.pollInFlight) {
      await this.pollInFlight;
    }
    this.updateStatus({ state: 'stopped', pid: undefined });
  }

  private async executeSinglePoll(ctx: ChannelContext, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;

    const stateRec = this.store.getState(this.providerId);
    this.updateStatus({ lastPollAt: Date.now() });

    let childEnv: NodeJS.ProcessEnv;
    let redactor: SecretRedactor;
    try {
      ({ childEnv, redactor } = this.buildChildEnv(stateRec.cursor, ctx.log));
    } catch (err) {
      const msg = errMsg(err);
      this.updateStatus({ state: 'failed', lastError: msg, pid: undefined });
      ctx.log('error', `provider ${this.providerId} environment setup failed: ${msg}`);
      return;
    }

    const spawned = await this.spawnProcess(childEnv);
    if (!spawned.ok) {
      const msg = redactor.redact(errMsg(spawned.error));
      this.updateStatus({
        state: isFatalSpawnError(spawned.error) ? 'failed' : this.currentStatus.state,
        lastError: msg,
        pid: undefined,
      });
      ctx.log('error', `provider ${this.providerId} poll spawn failed: ${msg}`);
      return;
    }

    const { child, closed } = spawned;
    this.activeChild = child;
    this.updateStatus({ pid: child.pid });

    // Send current cursor & state over stdin (never secrets).
    child.stdin.on('error', () => {});
    try {
      const payload = JSON.stringify({
        cursor: stateRec.cursor,
        state: stateRec.state,
        provider: this.providerId,
        account: this.providerId,
      });
      child.stdin.end(payload + '\n');
    } catch {
      // Child closed stdin early.
    }

    let timedOut = false;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      void terminateChild(child, this.shutdownGraceMs);
    }, this.timeoutMs);

    const pendingStateUpdates: ProviderStateUpdate[] = [];
    let hadTransientEmitFailure = false;
    let frameQueue = Promise.resolve();
    const enqueue = (fn: () => Promise<void>) => {
      frameQueue = frameQueue.then(fn, fn);
    };

    const decoder = new FrameDecoder((line, err) => {
      ctx.log('warn', `provider ${this.providerId} dropped malformed JSONL line`, {
        line: redactor.redact(line.slice(0, 200)),
        error: redactor.redact(errMsg(err)),
      });
    });

    const handleDecoded = (frame: unknown) => {
      enqueue(async () => {
        if (!isObject(frame)) {
          ctx.log('warn', `provider ${this.providerId} dropped non-object frame`);
          return;
        }
        const type = typeof frame.type === 'string' ? frame.type : undefined;

        if (type === 'state' || type === 'state.set') {
          pendingStateUpdates.push(extractStateUpdate(frame));
          return;
        }

        if (type === 'log') {
          const level = normalizeLogLevel(frame.level);
          const msg = redactor.redact(typeof frame.msg === 'string' ? frame.msg : String(frame.msg ?? ''));
          const data = frame.data !== undefined ? redactor.redactUnknown(frame.data) : undefined;
          ctx.log(level, msg, data);
          return;
        }

        if (type === 'inbound') {
          const dedupKey = typeof frame.dedupKey === 'string' ? frame.dedupKey : undefined;
          const outcome = await this.processInbound(frame.envelope, dedupKey, ctx, redactor);
          if (outcome.status === 'transient_error') {
            hadTransientEmitFailure = true;
          }
          return;
        }

        if (type === undefined && isBareEnvelopeCandidate(frame)) {
          const outcome = await this.processInbound(frame, undefined, ctx, redactor);
          if (outcome.status === 'transient_error') {
            hadTransientEmitFailure = true;
          }
          return;
        }

        ctx.log('debug', `provider ${this.providerId} ignored unknown frame type ${String(type)}`);
      });
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      for (const frame of decoder.push(chunk)) {
        handleDecoded(frame);
      }
    });
    child.stdout.on('end', () => {
      for (const frame of decoder.push('\n')) {
        handleDecoded(frame);
      }
    });

    attachStderrLogger(child.stderr, this.providerId, redactor, ctx.log);

    const exit = await closed;
    clearTimeout(timeoutTimer);
    await frameQueue;

    if (this.activeChild === child) {
      this.activeChild = undefined;
    }

    if (signal.aborted) {
      this.updateStatus({ pid: undefined });
      return;
    }

    if (timedOut) {
      const msg = `poll timed out after ${this.timeoutMs}ms`;
      this.updateStatus({ lastError: msg, pid: undefined });
      ctx.log('warn', `provider ${this.providerId} ${msg}`);
      return;
    }

    if (exit.code !== 0 || exit.signal !== null) {
      const msg = redactor.redact(`poll process ${formatExitReason(exit.code, exit.signal)}`);
      this.updateStatus({ lastError: msg, pid: undefined });
      ctx.log('warn', `provider ${this.providerId} ${msg}`);
      return;
    }

    if (hadTransientEmitFailure) {
      const msg = 'one or more inbound events failed transiently; deferring cursor commit';
      this.updateStatus({ lastError: msg, pid: undefined });
      ctx.log('warn', `provider ${this.providerId}: ${msg}`);
      return;
    }

    for (const upd of pendingStateUpdates) {
      this.store.setState(this.providerId, upd);
    }

    this.store.pruneDedup(this.providerId);
    this.updateStatus({ lastError: undefined, pid: undefined });
  }

  // ---- shared helpers -----------------------------------------------------

  private async processInboundWithRetry(
    rawEnvelope: unknown,
    explicitDedupKey: string | undefined,
    ctx: ChannelContext,
    redactor: SecretRedactor,
    signal: AbortSignal,
  ): Promise<void> {
    const maxRetries = 5;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const outcome = await this.processInbound(rawEnvelope, explicitDedupKey, ctx, redactor);
      if (outcome.status !== 'transient_error' || signal.aborted || attempt === maxRetries) {
        return;
      }
      await sleep(Math.min(5_000, 100 * 2 ** attempt), signal);
    }
  }

  private async processInbound(
    rawEnvelope: unknown,
    explicitDedupKey: string | undefined,
    ctx: ChannelContext,
    redactor: SecretRedactor,
  ): Promise<EmitOutcome> {
    const normalized = normalizeProviderEnvelope(rawEnvelope, this.providerId);
    if (!normalized.ok) {
      ctx.log('warn', `provider ${this.providerId} dropped invalid inbound envelope`, {
        errors: normalized.errors.slice(0, 3),
      });
      return { status: 'invalid', errors: normalized.errors };
    }

    const envelope = normalized.envelope;
    const dedupKey =
      explicitDedupKey !== undefined && explicitDedupKey.length > 0
        ? explicitDedupKey
        : envelope.id;

    if (!this.store.claimDedup(this.providerId, dedupKey)) {
      return { status: 'deduplicated' };
    }

    try {
      const result = await ctx.emit(envelope);
      if (result.accepted) {
        this.updateStatus({ lastEventAt: Date.now() });
        return { status: 'accepted', result };
      }
      if (result.permanent) {
        return { status: 'permanent', result };
      }
      // Transient rejection: unclaim so the event can retry on the next poll or restart.
      this.store.unclaimDedup(this.providerId, dedupKey);
      return { status: 'transient_error', error: redactor.redact(result.error ?? 'emit not accepted') };
    } catch (err) {
      this.store.unclaimDedup(this.providerId, dedupKey);
      const msg = redactor.redact(errMsg(err));
      ctx.log('warn', `provider ${this.providerId} emit failed transiently: ${msg}`);
      return { status: 'transient_error', error: msg };
    }
  }

  private buildChildEnv(
    cursor: string | null,
    log: ChannelContext['log'],
  ): { childEnv: NodeJS.ProcessEnv; redactor: SecretRedactor } {
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    const secretValues: string[] = [];

    if (this.env) {
      for (const [key, rawVal] of Object.entries(this.env)) {
        let resolved = rawVal;
        if (this.resolveEnvRefs && rawVal.startsWith('env:')) {
          const refName = rawVal.slice(4);
          const hostVal = process.env[refName];
          if (hostVal === undefined) {
            throw new Error(`provider.env.${key}: environment variable ${refName} is not set`);
          }
          resolved = hostVal;
        }
        childEnv[key] = resolved;
        if (resolved.length > 0) {
          secretValues.push(resolved);
        }
      }
    }

    if (this.secretRefs) {
      for (const [childKey, hostVar] of Object.entries(this.secretRefs)) {
        const hostVal = process.env[hostVar];
        if (hostVal === undefined) {
          log(
            'warn',
            `provider ${this.providerId}: secretRefs.${childKey} references unset environment variable ${hostVar}`,
          );
          continue;
        }
        childEnv[childKey] = hostVal;
        if (hostVal.length > 0) {
          secretValues.push(hostVal);
        }
      }
    }

    childEnv.AIO_PROVIDER_ID = this.providerId;
    childEnv.AIO_PROVIDER_CURSOR = cursor ?? '';

    return { childEnv, redactor: new SecretRedactor(secretValues) };
  }

  private spawnProcess(
    childEnv: NodeJS.ProcessEnv,
  ): Promise<
    | { ok: true; child: SpawnedChild; closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }> }
    | { ok: false; error: unknown }
  > {
    return new Promise((resolve) => {
      const child = spawn(this.command, this.args, {
        cwd: this.cwd,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => {
        child.once('close', (code, sig) => done({ code, signal: sig }));
      });
      const onError = (error: Error) => {
        child.off('spawn', onSpawn);
        resolve({ ok: false, error });
      };
      const onSpawn = () => {
        child.off('error', onError);
        // Prevent unhandled error events after spawn.
        child.on('error', () => {});
        resolve({ ok: true, child, closed });
      };
      child.once('error', onError);
      child.once('spawn', onSpawn);
    });
  }

  private updateStatus(patch: Partial<ProviderStatus>): void {
    this.currentStatus = { ...this.currentStatus, ...patch };
    this.onStatus?.(this.status());
  }
}

function sendInboundResult(
  writeFrame: (frame: unknown) => void,
  id: string,
  outcome: EmitOutcome,
): void {
  switch (outcome.status) {
    case 'accepted':
      writeFrame({ v: PROTOCOL_VERSION, type: 'result', id, ok: true, value: outcome.result });
      return;
    case 'deduplicated':
      writeFrame({
        v: PROTOCOL_VERSION,
        type: 'result',
        id,
        ok: true,
        value: { accepted: true, deduplicated: true },
      });
      return;
    case 'permanent':
      writeFrame({ v: PROTOCOL_VERSION, type: 'result', id, ok: true, value: outcome.result });
      return;
    case 'invalid':
      writeFrame({
        v: PROTOCOL_VERSION,
        type: 'result',
        id,
        ok: false,
        error: { code: 'invalid_envelope', message: outcome.errors.slice(0, 3).join('; '), retryable: false },
      });
      return;
    case 'transient_error':
      writeFrame({
        v: PROTOCOL_VERSION,
        type: 'result',
        id,
        ok: false,
        error: { code: 'emit_failed', message: outcome.error, retryable: true },
      });
      return;
  }
}

function attachStderrLogger(
  stderr: Readable,
  providerId: string,
  redactor: SecretRedactor,
  log: ChannelContext['log'],
): void {
  stderr.setEncoding('utf8');
  let buf = '';
  const flushLine = (rawLine: string) => {
    const trimmed = rawLine.trimEnd();
    if (!trimmed) return;
    log('warn', `[provider:${providerId}] ${redactor.redact(trimmed)}`, { stream: 'stderr' });
  };
  stderr.on('data', (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      flushLine(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  });
  stderr.on('end', () => {
    if (buf.length > 0) {
      flushLine(buf);
      buf = '';
    }
  });
}

function extractStateUpdate(frame: Record<string, unknown>): ProviderStateUpdate {
  const update: ProviderStateUpdate = {};
  if ('cursor' in frame) {
    if (typeof frame.cursor === 'string' || frame.cursor === null) {
      update.cursor = frame.cursor;
    } else if (frame.cursor !== undefined) {
      update.cursor = String(frame.cursor);
    }
  }
  if ('state' in frame) {
    update.state = frame.state;
  }
  return update;
}

function isBareEnvelopeCandidate(raw: Record<string, unknown>): boolean {
  return (
    typeof raw.id === 'string' &&
    isObject(raw.conversation) &&
    isObject(raw.sender) &&
    Array.isArray(raw.content)
  );
}

function normalizeLogLevel(v: unknown): 'debug' | 'info' | 'warn' | 'error' | 'fatal' {
  switch (v) {
    case 'debug':
    case 'info':
    case 'warn':
    case 'error':
    case 'fatal':
      return v;
    default:
      return 'info';
  }
}

async function terminateChild(child: SpawnedChild, graceMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => {
    child.once('close', () => resolve());
  });
  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }
  const done = await Promise.race([
    exited.then(() => true),
    sleep(graceMs).then(() => false),
  ]);
  if (!done && child.exitCode === null && child.signalCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already exited.
    }
    await exited;
  }
}

function isFatalSpawnError(err: unknown): boolean {
  const e = err as { code?: unknown; syscall?: unknown } | undefined;
  return (
    typeof e?.syscall === 'string' &&
    e.syscall.startsWith('spawn') &&
    (e.code === 'ENOENT' || e.code === 'EACCES' || e.code === 'ENOTDIR')
  );
}

function formatExitReason(code: number | null, signal: NodeJS.Signals | null): string {
  if (signal !== null) return `killed by ${signal}`;
  if (code !== null) return `exited with code ${code}`;
  return 'exited';
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}
