import { join } from 'node:path';
import {
  AdapterError,
  type ChannelAdapter,
  type ChannelCaps,
  type ChannelContext,
  type RenderedMessage,
  type ReplyRoute,
  type SendOp,
  type SendResult,
} from '@agents-io/protocol';
import {
  ProviderRunner,
  type ProviderBackoffOptions,
  type ProviderMode,
  type ProviderStatus,
} from './runner.js';
import { ProviderStore } from './store.js';

/** Default capabilities for an inbound event-source provider channel. */
export const PROVIDER_CHANNEL_CAPS: ChannelCaps = {
  text: { maxChars: 16_000, markdown: 'none' },
  edit: false,
  buttons: false,
  media: { in: [], out: [] },
  voiceOut: 'none',
  threads: false,
  approvals: 'none',
  defaultTier: 'final',
  evidence: ['none', 'device_only'],
  declaresSender: false,
};

export interface ProviderPlacement {
  machine: string;
  local: boolean;
}

export interface ProviderChannelOptions {
  /** Provider instance identifier (used as `account`, `source.provider`, and state key). */
  account: string;
  mode: ProviderMode;
  command: string;
  args?: string[];
  cwd?: string;
  /** Child environment variables (treated as sensitive; never stored or logged). */
  env?: Record<string, string>;
  /** Maps child env var names to host `process.env` variable names. */
  secretRefs?: Record<string, string>;
  /** Resolve `env:NAME` references in `env` at spawn time (default `true`). */
  resolveEnvRefs?: boolean;
  /** Poll interval in ms (`poll` mode, default 60_000). */
  intervalMs?: number;
  /** Per-poll timeout in ms (`poll` mode, default 30_000). */
  timeoutMs?: number;
  /** Crash restart backoff (`daemon` mode). */
  backoff?: ProviderBackoffOptions;
  /** Daemon uptime threshold in ms to reset backoff (default 10_000). */
  stabilityThresholdMs?: number;
  /** Grace period in ms between SIGTERM and SIGKILL (default 2_000). */
  shutdownGraceMs?: number;
  /** Deduplication retention TTL in ms (default 30 days). */
  dedupTtlMs?: number;
  /** Execution machine declaration (default `'local'`). */
  machine?: string;
  /** Persistent state directory for SQLite DB (`:memory:` when omitted). */
  stateDir?: string;
  /** Optional externally-managed store (caller owns lifecycle if supplied). */
  store?: ProviderStore;
  /** Optional status listener. */
  onStatus?: (status: ProviderStatus) => void;
  /** Optional random source for deterministic backoff jitter in tests. */
  random?: () => number;
}

/**
 * `ChannelAdapter` hosting a custom event-source provider in `daemon` or `poll` mode.
 */
export class ProviderChannel implements ChannelAdapter {
  readonly id = 'provider';
  readonly providerId: string;
  readonly placement: ProviderPlacement;
  readonly store: ProviderStore;
  private readonly ownsStore: boolean;
  private readonly runner: ProviderRunner;
  private closed = false;

  constructor(opts: ProviderChannelOptions) {
    this.providerId = opts.account;
    const machine = opts.machine ?? 'local';
    this.placement = { machine, local: machine === 'local' };

    if (opts.store) {
      this.store = opts.store;
      this.ownsStore = false;
    } else {
      const dbPath = opts.stateDir ? join(opts.stateDir, 'provider.db') : ':memory:';
      this.store = new ProviderStore({ path: dbPath, dedupTtlMs: opts.dedupTtlMs });
      this.ownsStore = true;
    }

    this.runner = new ProviderRunner({
      providerId: this.providerId,
      mode: opts.mode,
      command: opts.command,
      args: opts.args,
      cwd: opts.cwd,
      env: opts.env,
      secretRefs: opts.secretRefs,
      resolveEnvRefs: opts.resolveEnvRefs,
      intervalMs: opts.intervalMs,
      timeoutMs: opts.timeoutMs,
      backoff: opts.backoff,
      stabilityThresholdMs: opts.stabilityThresholdMs,
      shutdownGraceMs: opts.shutdownGraceMs,
      machine,
      store: this.store,
      onStatus: opts.onStatus,
      random: opts.random,
    });
  }

  caps(_account: string): ChannelCaps {
    return PROVIDER_CHANNEL_CAPS;
  }

  /** Live health and placement status snapshot (never contains credentials). */
  status(): ProviderStatus {
    return this.runner.status();
  }

  async start(ctx: ChannelContext): Promise<void> {
    await this.runner.run(ctx);
  }

  /** Manually trigger one poll cycle in `poll` mode (honors overlap protection). */
  triggerPoll(ctx: ChannelContext): Promise<boolean> {
    return this.runner.triggerPoll(ctx);
  }

  async send(_route: ReplyRoute, _msg: RenderedMessage, _op: SendOp): Promise<SendResult> {
    throw new AdapterError('unsupported', 'provider channel does not support outbound send', false);
  }

  /** Terminate any running child process cleanly and close the owned store. Idempotent. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.runner.stop();
    if (this.ownsStore) {
      this.store.close();
    }
  }
}
