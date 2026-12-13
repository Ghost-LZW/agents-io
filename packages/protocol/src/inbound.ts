import { Type, type Static } from '@sinclair/typebox';
import { ContentBlock, Evidence, OriginEvidence, Principal, ReplyRoute, V } from './common.js';

export const ConversationKind = Type.Union([
  Type.Literal('dm'),
  Type.Literal('group'),
  Type.Literal('thread'),
  Type.Literal('meeting'),
  Type.Literal('call'),
  Type.Literal('mail'),
  Type.Literal('other'),
]);

/** Exhaustive set of typed input source kinds. */
export const SOURCE_KINDS = [
  'owner_device',
  'owner_voice',
  'channel',
  'a2a',
  'agent_send',
  'conversation_relay',
  'task_handoff',
  'inbox_wake',
  'pr_event',
  'extension_event',
  'agents_api',
  'webhook',
  'timer',
  'unknown',
] as const;

export const SourceKind = Type.Union([
  Type.Literal('owner_device'),
  Type.Literal('owner_voice'),
  Type.Literal('channel'),
  Type.Literal('a2a'),
  Type.Literal('agent_send'),
  Type.Literal('conversation_relay'),
  Type.Literal('task_handoff'),
  Type.Literal('inbox_wake'),
  Type.Literal('pr_event'),
  Type.Literal('extension_event'),
  Type.Literal('agents_api'),
  Type.Literal('webhook'),
  Type.Literal('timer'),
  Type.Literal('unknown'),
]);
export type SourceKind = Static<typeof SourceKind>;

const SOURCE_KIND_SET: ReadonlySet<string> = new Set(SOURCE_KINDS);

/**
 * Normalize an untrusted source kind. Returns `value` if it is in `SOURCE_KINDS`,
 * otherwise always returns `'unknown'` (never upgrades an unknown value to a more trusted source).
 */
export function normalizeSourceKind(value: unknown): SourceKind {
  return typeof value === 'string' && SOURCE_KIND_SET.has(value) ? (value as SourceKind) : 'unknown';
}

export const InputSourceChannel = Type.Object({
  id: Type.String(),
  kind: Type.String(),
  name: Type.Optional(Type.String()),
});
export type InputSourceChannel = Static<typeof InputSourceChannel>;

/**
 * Typed provenance metadata describing how an input arrived. On `InboundEnvelope` this is an
 * adapter claim; on `InputRecord` it is validated and stamped by the gateway/ingress.
 */
export const InputSource = Type.Object({
  kind: SourceKind,
  conversationId: Type.Optional(Type.String()),
  title: Type.Optional(Type.String()),
  manager: Type.Optional(Type.String()),
  machineId: Type.Optional(Type.String()),
  channel: Type.Optional(InputSourceChannel),
  replyTo: Type.Optional(Type.String()),
  chainId: Type.Optional(Type.String()),
  hop: Type.Optional(Type.Integer({ minimum: 0 })),
  provider: Type.Optional(Type.String()),
  webhook: Type.Optional(Type.String()),
});
export type InputSource = Static<typeof InputSource>;

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/**
 * Parse a wire `InputSource` object accepting both camelCase (`conversationId`, `machineId`,
 * `replyTo`, `chainId`) and snake_case (`conversation_id`, `machine_id`, `reply_to`, `chain_id`)
 * field names. Unrecognized `kind` values always fall back to `'unknown'`.
 */
export function parseInputSource(raw: unknown): InputSource {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { kind: 'unknown' };
  const r = raw as Record<string, unknown>;
  const kind = normalizeSourceKind(r.kind);
  const conversationId = nonEmptyString(r.conversationId) ?? nonEmptyString(r.conversation_id);
  const title = nonEmptyString(r.title);
  const manager = nonEmptyString(r.manager);
  const machineId = nonEmptyString(r.machineId) ?? nonEmptyString(r.machine_id);
  const replyTo = nonEmptyString(r.replyTo) ?? nonEmptyString(r.reply_to);
  const chainId = nonEmptyString(r.chainId) ?? nonEmptyString(r.chain_id);
  const hop = typeof r.hop === 'number' && Number.isInteger(r.hop) && r.hop >= 0 ? r.hop : undefined;
  const provider = nonEmptyString(r.provider);
  const webhook = nonEmptyString(r.webhook);
  let channel: InputSourceChannel | undefined;
  if (r.channel && typeof r.channel === 'object' && !Array.isArray(r.channel)) {
    const ch = r.channel as Record<string, unknown>;
    const id = nonEmptyString(ch.id);
    const chKind = nonEmptyString(ch.kind);
    const name = nonEmptyString(ch.name);
    if (id !== undefined && chKind !== undefined) {
      channel = { id, kind: chKind, ...(name !== undefined ? { name } : {}) };
    }
  }
  return {
    kind,
    ...(conversationId !== undefined ? { conversationId } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(manager !== undefined ? { manager } : {}),
    ...(machineId !== undefined ? { machineId } : {}),
    ...(channel !== undefined ? { channel } : {}),
    ...(replyTo !== undefined ? { replyTo } : {}),
    ...(chainId !== undefined ? { chainId } : {}),
    ...(hop !== undefined ? { hop } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(webhook !== undefined ? { webhook } : {}),
  };
}

/**
 * What a channel adapter claims about one inbound message. Everything here is a
 * claim: identity conclusions are made by the host's `Policy.identify`, never by
 * the adapter.
 */
export const InboundEnvelope = Type.Object({
  v: V,
  /** Message id in the adapter's namespace; the dedup key together with `channel`. */
  id: Type.String(),
  channel: Type.String(),
  account: Type.String(),
  conversation: Type.Object({
    id: Type.String(),
    kind: ConversationKind,
    threadId: Type.Optional(Type.String()),
  }),
  sender: Type.Object({
    /** Platform account id within this channel (e.g. a Lark union_id, an email address). */
    channelUserId: Type.String(),
    displayName: Type.Optional(Type.String()),
    isBot: Type.Optional(Type.Boolean()),
    evidence: Evidence,
    /**
     * Identity the sender declared out-of-band of the text, e.g. the run reference an
     * agent attached to its own outbound message. Adapters must only fill it from
     * message metadata they control, never from message text.
     */
    declared: Type.Optional(Type.String()),
    /**
     * Where the sending agent says this message sits in a chain of agent messages, from
     * metadata the adapter controls (mail `X-Agents-IO-Hop`, only on an authenticated
     * message): `hop` is the hop this message has at the recipient, `chain` an opaque id.
     * A claim like `declared`: the gateway takes it only from trusted agent accounts
     * (`policy.agentAccounts`), as `InputRecord.cause` with basis `declared`.
     */
    cause: Type.Optional(Type.Object({ hop: Type.Integer({ minimum: 1 }), chain: Type.Optional(Type.String()) })),
  }),
  content: Type.Array(ContentBlock),
  /** People and bots @-mentioned in the message, in platform ids. */
  mentions: Type.Optional(
    Type.Array(Type.Object({ id: Type.String(), name: Type.Optional(Type.String()), isBot: Type.Optional(Type.Boolean()) })),
  ),
  /**
   * The reply chain as the platform gives it, in the adapter's message id namespace: the first
   * message of the chain or topic (`rootMessageId`) and the message this one replies to
   * (`parentMessageId`), e.g. Lark `root_id` / `parent_id`. Only when the platform sets them.
   * Copied into `InputRecord.channelContext` under the same names, for hosts; not shown to the
   * model (a replied-to message reaches it as a `quote` block).
   */
  rootMessageId: Type.Optional(Type.String()),
  parentMessageId: Type.Optional(Type.String()),
  /** Small scalar facts (subject, chat name…); becomes InputRecord.channelContext. */
  context: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()]))),
  /** null = do not reply (e.g. observe-only meeting transcript). */
  replyRoute: Type.Union([ReplyRoute, Type.Null()]),
  /** Adapter's hint (`dispatch` = addressed to us); binding tables decide where the input goes. */
  admission: Type.Optional(
    Type.Union([Type.Literal('dispatch'), Type.Literal('observe'), Type.Literal('drop')]),
  ),
  modeHint: Type.Optional(Type.Union([Type.Literal('queue'), Type.Literal('steer'), Type.Literal('interrupt')])),
  /** Revision of an earlier envelope (latest wins), e.g. a re-recognized caption sentence. */
  revisionOf: Type.Optional(Type.String()),
  /** Unix ms when the platform says the message was sent. */
  sentAt: Type.Optional(Type.Number()),
  /** Adapter's claimed typed source metadata (validated and stamped by ingress). */
  source: Type.Optional(InputSource),
  /** Platform payload. The core never reads it. */
  raw: Type.Optional(Type.Unknown()),
});
export type InboundEnvelope = Static<typeof InboundEnvelope>;

export const OriginKind = Type.Union([
  Type.Literal('human'),
  Type.Literal('agent'),
  Type.Literal('channel_event'),
  Type.Literal('system'),
  Type.Literal('peer'),
]);

/** One `ownerBy` matcher configured by the owner on a north module (ID-10 amendment). */
export const OwnerByRule = Type.Object(
  {
    tenant: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    user: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  },
  { additionalProperties: false },
);
export type OwnerByRule = Static<typeof OwnerByRule>;

/**
 * Authenticated request identity relayed by an upstream hub (ID-10 amendment): checked by the
 * kernel against a module's configured `ownerBy` rules; a request with `via` or `user` starting
 * with `link:` never has owner standing.
 */
export const RequestBy = Type.Object(
  {
    tenant: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    user: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    workspace: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    via: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  },
  { additionalProperties: true },
);
export type RequestBy = Static<typeof RequestBy>;

/** Stamped by the gateway after `Policy.identify`. Clients cannot set it. */
export const Origin = Type.Object({
  kind: OriginKind,
  /** null = unknown sender. */
  principal: Type.Union([Principal, Type.Null()]),
  /** What the channel proved, or `daemon` for a record this daemon produced itself (an agent's turn). */
  evidence: OriginEvidence,
  /** Accepted declared identity (only when policy trusts the sending account). */
  declared: Type.Optional(Type.String()),
  /** Authenticated upstream request identity checked against a module's configured `ownerBy` (ID-10). */
  by: Type.Optional(RequestBy),
  /** Message produced by this deployment's own agents, echoed back by the channel. */
  self: Type.Optional(Type.Boolean()),
  /** routeKey of where it came from. */
  via: Type.String(),
  adapter: Type.String(),
});
export type Origin = Static<typeof Origin>;

/**
 * Where an agent-originated input comes from in a chain of agent messages
 * (docs/design/agent-messaging §4.3). Concluded by the daemon, never by a client or an
 * adapter; only on inputs with `origin.kind === "agent"`. Human, host and system inputs
 * have none: they are hop 0, the root of their own chain.
 */
export const InputCause = Type.Object({
  /** The sender: a session address `<agent>/<sessionKey>` of this deployment, or the channel identity `<channel>:<channelUserId>` of an outside agent. */
  peer: Type.String(),
  /**
   * How the daemon knows: `internal` (produced inside this daemon by an agent's turn),
   * `recovered` (a message this deployment sent, back through a channel: found in the
   * outbound index), `declared` (a trusted agent account said so out-of-band), `none`
   * (only that it is an agent; the chain is broken).
   */
  basis: Type.Union([Type.Literal('internal'), Type.Literal('recovered'), Type.Literal('declared'), Type.Literal('none')]),
  /** Hops from the root: 1 = produced by a turn the root input triggered. Absent when the chain is broken (`none`). */
  hop: Type.Optional(Type.Integer({ minimum: 1 })),
  /** Chain id: the root input's inputId (`declared`: the opaque id the sender gave). */
  chain: Type.Optional(Type.String()),
  /** The turn of this deployment that produced it. */
  from: Type.Optional(Type.Object({ sessionKey: Type.String(), turnId: Type.String() })),
  /** Principal id of the root input (null = unknown). A tag only, never used to grant anything. */
  rootPrincipal: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  /** Provenance flags of the producing turn, carried over so relaying never launders them (decision 4/5). */
  carried: Type.Optional(Type.Object({ external: Type.Boolean(), watched: Type.Boolean(), group: Type.Boolean() })),
});
export type InputCause = Static<typeof InputCause>;

export const WakeStandingKind = Type.Union([
  Type.Literal('owner'),
  Type.Literal('self'),
  Type.Literal('other'),
]);
export type WakeStandingKind = Static<typeof WakeStandingKind>;

/**
 * Kernel-stamped standing carried by a timer or turn-schedule wake input (`WN-3`, `ID-6`, `SC-3`).
 * - `owner`: set by the owner, a host connection, or deployment config; wakes with owner standing.
 * - `self`: set by the target session itself; wakes under `profile` (the profile the session was
 *   open with when armed, never stronger).
 * - `other`: set by any other caller; wakes under that party's weaker standing (`restricted` under
 *   defaultPolicy), never escalating to a stronger open session profile.
 * Never accepted from `ClientInput` or `InboundEnvelope`, never placed in `channelContext`, and
 * never rendered in `preface.ts`.
 */
export const WakeStanding = Type.Object({
  kind: WakeStandingKind,
  profile: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  timerId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  scheduleId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
});
export type WakeStanding = Static<typeof WakeStanding>;

export const InputRecord = Type.Object({
  inputId: Type.String(),
  waitForTurn: Type.Optional(Type.Literal(true)),
  origin: Origin,
  content: Type.Array(ContentBlock),
  replyRoute: Type.Union([ReplyRoute, Type.Null()]),
  /**
   * `channel:<channel>/<message id>` of the channel message this input is, stamped by the
   * gateway from the (verified) envelope; absent for local, host, system and agent-tool inputs.
   * The same key `input.verify` / `aio verify` and the host queue use, so an agent can hand it
   * to a host command and the host can check the author itself. Clients cannot set it.
   */
  channelRef: Type.Optional(Type.String()),
  /**
   * Agent-originated inputs only: the chain this input is part of (`InputCause`), stamped
   * by the daemon; copied unchanged when the same input moves (watch forwarding, topic
   * handover, `inbound.redispatch`). Clients and adapters cannot set it.
   */
  cause: Type.Optional(InputCause),
  /**
   * Task-run inputs only: the opaque id the host gave in `run.start.correlation`, kept so the
   * run's log and `run.ended` can name it. Never shown to the model; clients and adapters cannot set it.
   */
  correlation: Type.Optional(Type.String()),
  /** Typed input source and metadata, stamped by the gateway/ingress. */
  source: Type.Optional(InputSource),
  /**
   * Kernel-stamped causal delegation chain of session keys for appointed-agent review turns (`RQ-8`).
   * Never accepted from `ClientInput`, never placed in `channelContext`, and never rendered in `preface.ts`.
   */
  delegationChain: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  /**
   * Kernel-stamped wake standing for timer and turn-schedule wakes (`WN-3`, `ID-6`, `SC-3`).
   * Never accepted from `ClientInput` or `InboundEnvelope`, and never rendered in `preface.ts`.
   */
  wakeStanding: Type.Optional(WakeStanding),
  /** Small scalar facts a harness may surface to the model (chat name, sender name…). */
  channelContext: Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()])),
});
export type InputRecord = Static<typeof InputRecord>;
