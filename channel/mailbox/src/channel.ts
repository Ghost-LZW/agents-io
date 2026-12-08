import { Type } from '@sinclair/typebox';
import type { ChannelAdapter, ChannelCaps, ChannelContext, ChannelInit, ChannelModule, EmitResult, InboundEnvelope, RenderedMessage, ReplyRoute, SendOp, SendResult } from '@agents-io/protocol';
import { MODES, type Mode } from './store.js';

/*
 * The channel type `mailbox` (docs/design/agent-mailbox §2.1, §7.1, §7.3): the transport end of the
 * agent mailbox. Its adapter emits each admitted letter as an inbound envelope and takes what a
 * letter's turn sends on the letter's reply route as a candidate reply, transmitting nothing
 * itself: the feature module `mailbox` picks the one reply at the end of the turn. Nothing has to
 * be configured: the composition root gives the type an implicit entry (`{ type: "mailbox",
 * account: "me" }`, `ChannelRegistryOptions.implicit`), and the module turns it on at first use.
 */

export const MAILBOX = 'mailbox';
export const DEFAULT_MAILBOX_PORT = 7445;

/** A `mailbox` entry's own keys, as written (all optional: §12). */
export type MailboxChannelEntry = {
  type: 'mailbox';
  account?: string;
  /** `false` keeps the feature off: no listener; `aio mail` says so. */
  enabled?: boolean;
  /** Over the card in the mailbox's table (the name and bio pals see). */
  name?: string;
  bio?: string;
  /** Where pals pair, push and poll; `false` for a side that only polls. Default `0.0.0.0`, 7445 (the next free up to 7454). */
  listen?: false | { host?: string; port?: number };
  /** What invite links and addresses carry; default `http://<host>:<port>`. */
  publicUrl?: string;
  /** Who answers letters; default the default agent. */
  agent?: string;
  /** Where context letters go; default `policy.ownerSessionKey`, else the pal's own session. */
  homeSession?: string;
  /** A new pal's mode: `draft` (default), `answer` or `context`. */
  defaultMode?: Mode;
  /** The sender's outbox bounds (§5.4). */
  outbox?: { days?: number; perPal?: { events?: number; bytes?: number }; total?: { events?: number; bytes?: number } };
  /** Letters kept for `aio mail read` (default 90 days). */
  keepDays?: number;
};

/** A `mailbox` entry resolved: every key at its value. */
export type MailboxSettings = {
  type: 'mailbox';
  enabled: boolean;
  name?: string;
  bio?: string;
  listen: false | { host: string; port: number };
  publicUrl?: string;
  agent?: string;
  homeSession?: string;
  defaultMode: Mode;
  outbox: { days: number; perPal: { events: number; bytes: number }; total: { events: number; bytes: number } };
  keepDays: number;
};

const Bound = Type.Object({ events: Type.Optional(Type.Integer({ minimum: 1 })), bytes: Type.Optional(Type.Integer({ minimum: 1024 })) }, { additionalProperties: false });

const Keys = {
  enabled: Type.Optional(Type.Boolean()),
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
  bio: Type.Optional(Type.String({ maxLength: 80 })),
  listen: Type.Optional(
    Type.Union([
      Type.Literal(false),
      Type.Object({ host: Type.Optional(Type.String({ minLength: 1 })), port: Type.Optional(Type.Integer({ minimum: 0, maximum: 65535 })) }, { additionalProperties: false }),
    ]),
  ),
  publicUrl: Type.Optional(Type.String({ pattern: '^https?://[^/?#]+(/[^?#]*)?$' })),
  agent: Type.Optional(Type.String({ minLength: 1 })),
  homeSession: Type.Optional(Type.String({ minLength: 1 })),
  defaultMode: Type.Optional(Type.Union(MODES.map((m) => Type.Literal(m)))),
  outbox: Type.Optional(
    Type.Object({ days: Type.Optional(Type.Integer({ minimum: 1, maximum: 30 })), perPal: Type.Optional(Bound), total: Type.Optional(Bound) }, { additionalProperties: false }),
  ),
  keepDays: Type.Optional(Type.Integer({ minimum: 1 })),
};

export function resolveMailbox(e: MailboxChannelEntry): MailboxSettings {
  const listen = e.listen === false ? false : { host: e.listen?.host ?? '0.0.0.0', port: e.listen?.port ?? DEFAULT_MAILBOX_PORT };
  return {
    type: 'mailbox',
    enabled: e.enabled !== false,
    ...(e.name !== undefined ? { name: e.name } : {}),
    ...(e.bio !== undefined ? { bio: e.bio } : {}),
    listen,
    ...(e.publicUrl !== undefined ? { publicUrl: e.publicUrl.replace(/\/+$/, '') } : {}),
    ...(e.agent !== undefined ? { agent: e.agent } : {}),
    ...(e.homeSession !== undefined ? { homeSession: e.homeSession } : {}),
    defaultMode: e.defaultMode ?? 'draft',
    outbox: {
      days: e.outbox?.days ?? 7,
      perPal: { events: e.outbox?.perPal?.events ?? 64, bytes: e.outbox?.perPal?.bytes ?? 4 * 1024 * 1024 },
      total: { events: e.outbox?.total?.events ?? 512, bytes: e.outbox?.total?.bytes ?? 32 * 1024 * 1024 },
    },
    keepDays: e.keepDays ?? 90,
  };
}

const CAPS: ChannelCaps = {
  text: { maxChars: 16 * 1024, markdown: 'basic' },
  edit: false,
  buttons: false,
  media: { in: [], out: [] },
  voiceOut: 'none',
  threads: true,
  approvals: 'none',
  defaultTier: 'final',
  // Every letter came with a valid token (or a transport's stamp): the platform's signature.
  evidence: ['platform_signed'],
  declaresSender: true,
  // Every sender is another person's agent: never a person, never the owner (ID-7, MB-1).
  agentSenders: true,
};

/** Why the adapter refused a send: never retried (the outbox settles it `rejected`). */
export class MailboxSendRefused extends Error {
  readonly retryable = false;
}

/** What the adapter asks the running mailbox (the feature module's, bound at its start). */
export interface MailboxCore {
  /** A send on a mailbox route: record it as a candidate reply, or throw `MailboxSendRefused`. */
  candidate(route: ReplyRoute, msg: RenderedMessage, op: SendOp): SendResult;
}

/**
 * The running mailbox of each channel state directory (one per daemon and account): a new adapter
 * started for the same directory (`console.liveChannels` replacing the entry) is handed to it.
 */
const successors = new Map<string, (next: MailboxAdapter) => void>();

/** Hear the next adapters started for `stateDir` (the feature module rebinds to each). Returns the unsubscribe. */
export function onMailboxAdapter(stateDir: string, fn: (next: MailboxAdapter) => void): () => void {
  successors.set(stateDir, fn);
  return () => {
    if (successors.get(stateDir) === fn) successors.delete(stateDir);
  };
}

/**
 * The adapter: one per daemon (`validateAll` refuses a second entry). The feature module finds
 * it through `KernelContext.channelFor` and binds itself (`bind`); until then every send is refused.
 */
export class MailboxAdapter implements ChannelAdapter {
  readonly id = MAILBOX;
  private ctx: ChannelContext | undefined;
  private core: MailboxCore | undefined;
  private readonly started: Promise<void>;
  private markStarted!: () => void;

  constructor(
    readonly account: string,
    readonly settings: MailboxSettings,
    readonly stateDir: string,
    readonly log: ChannelInit['log'],
  ) {
    this.started = new Promise((r) => (this.markStarted = r));
  }

  caps(): ChannelCaps {
    return CAPS;
  }

  async start(ctx: ChannelContext): Promise<void> {
    this.ctx = ctx;
    this.markStarted();
    successors.get(this.stateDir)?.(this);
    await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
    this.ctx = undefined;
  }

  /** The running mailbox binds itself (undefined: unbinds). */
  bind(core: MailboxCore | undefined): void {
    this.core = core;
  }

  /** Hand an envelope to the host (after the channel started); `accepted: false` when it is not running. */
  async emit(env: InboundEnvelope): Promise<EmitResult> {
    await Promise.race([this.started, new Promise((r) => setTimeout(r, 5000))]);
    const ctx = this.ctx;
    if (!ctx) return { accepted: false, error: 'the mailbox channel is not running' };
    return ctx.emit(env);
  }

  async send(route: ReplyRoute, msg: RenderedMessage, op: SendOp): Promise<SendResult> {
    if (!this.core) throw new MailboxSendRefused('the mailbox is not running');
    return this.core.candidate(route, msg, op);
  }
}

export const mailboxChannelModule: ChannelModule<MailboxChannelEntry, MailboxSettings> = {
  type: MAILBOX,
  ids: [MAILBOX],
  // Mounted onto the host's shared mux when present; poll-only on non-local tenants without a mux (TN-3).
  tenantSafe: true,
  entry: Keys,
  resolve: (e, ctx) => {
    if (ctx.tenant && !ctx.tenant.local) {
      if (e.listen !== undefined && e.listen !== false) {
        ctx.fail(`${ctx.where}.listen: the host sets a tenant's mailbox listener (TN-3: tenant ${ctx.tenant.name} is not in tenants.local)`);
      }
      if (e.publicUrl !== undefined) {
        ctx.fail(`${ctx.where}.publicUrl: the host sets a tenant's mailbox listener (TN-3: tenant ${ctx.tenant.name} is not in tenants.local)`);
      }
    }
    return resolveMailbox(e);
  },
  validateAll: (entries, ctx) => {
    if (entries.length > 1) ctx.fail(`channels[${entries[1]!.index}]: one mailbox entry per daemon (the first is channels[${entries[0]!.index}])`);
  },
  create: (entry, init) => ({ adapter: new MailboxAdapter(entry.account, entry, init.stateDir, init.log) }),
};
