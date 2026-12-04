import { Type, type Static } from '@sinclair/typebox';

export const WATCH_AGENT_EVENT_TYPES = ['agent.finished', 'agent.needs_you', 'turn.completed', 'attention.changed'] as const;
export const WatchAgentEventType = Type.Union([
  Type.Literal('agent.finished'),
  Type.Literal('agent.needs_you'),
  Type.Literal('turn.completed'),
  Type.Literal('attention.changed'),
]);
export type WatchAgentEventType = Static<typeof WatchAgentEventType>;

export const WatchAgentEventSource = Type.Object({
  event: Type.Optional(WatchAgentEventType),
  agent: Type.Optional(Type.String()),
  sessionKey: Type.Optional(Type.String()),
  machineId: Type.Optional(Type.String()),
});
export type WatchAgentEventSource = Static<typeof WatchAgentEventSource>;

export const WATCH_SOURCE_KINDS = ['channel', 'provider', 'webhook', 'schedule', 'agentEvent'] as const;
export const WatchSourceKind = Type.Union([
  Type.Literal('channel'),
  Type.Literal('provider'),
  Type.Literal('webhook'),
  Type.Literal('schedule'),
  Type.Literal('agentEvent'),
]);
export type WatchSourceKind = Static<typeof WatchSourceKind>;

/**
 * A watch subscribes a session to inputs that were not addressed to it — a group
 * the agent only listens to, the owner's inbox, a custom provider, a webhook, a
 * schedule firing, or another agent's lifecycle events. At least one source
 * selector (`channel`, `provider`, `webhook`, `schedule`, or `agentEvent`) must
 * be set.
 */
export const WatchSource = Type.Object({
  channel: Type.Optional(Type.String()),
  account: Type.Optional(Type.String()),
  /** A conversation id, or a kind to match every conversation of that kind. */
  conversation: Type.Optional(Type.String()),
  conversationKind: Type.Optional(
    Type.Union([Type.Literal('dm'), Type.Literal('group'), Type.Literal('thread'), Type.Literal('meeting'), Type.Literal('mail'), Type.Literal('other')]),
  ),
  /** Channel user ids; empty or absent = anyone. */
  senders: Type.Optional(Type.Array(Type.String())),
  /** Custom provider name (`env.channel === 'provider' && env.account === provider` or `env.source?.provider === provider`). */
  provider: Type.Optional(Type.String()),
  /** Webhook endpoint id (`env.channel === 'http-webhook' && (env.account === webhook || env.conversation.id === webhook)` or `env.source?.webhook === webhook`). */
  webhook: Type.Optional(Type.String()),
  /** Schedule id (`env.source?.kind === 'timer'` / `origin.via === 'schedule:' + schedule` or `context.schedule === schedule`). */
  schedule: Type.Optional(Type.String()),
  /** Agent lifecycle events (both external channel events and local gateway turn/attention events). */
  agentEvent: Type.Optional(WatchAgentEventSource),
});
export type WatchSource = Static<typeof WatchSource>;

/** Primary source kind of a watch source. */
export function watchSourceKind(source: WatchSource): WatchSourceKind {
  if (source.agentEvent !== undefined) return 'agentEvent';
  if (source.schedule !== undefined) return 'schedule';
  if (source.webhook !== undefined) return 'webhook';
  if (source.provider !== undefined) return 'provider';
  return 'channel';
}

/** Cheap deterministic filters; semantic judgement belongs to `Policy.triage`. */
export const WatchFilter = Type.Object({
  /** Case-insensitive substrings; any match passes. */
  keywords: Type.Optional(Type.Array(Type.String())),
  /** Pass only messages that mention one of these channel user ids. */
  mentions: Type.Optional(Type.Array(Type.String())),
  /** Drop this deployment's own echoes (default true). */
  excludeSelf: Type.Optional(Type.Boolean()),
});
export type WatchFilter = Static<typeof WatchFilter>;

export const WatchMode = Type.Union([
  /** Record as context; the next turn of the target session sees it. */
  Type.Literal('context'),
  /** Batch matches and start one turn per period (or when maxItems is reached). */
  Type.Literal('digest'),
  /** Start a turn for every match. */
  Type.Literal('trigger'),
]);
export type WatchMode = Static<typeof WatchMode>;

export const Watch = Type.Object({
  id: Type.String(),
  source: WatchSource,
  filter: Type.Optional(WatchFilter),
  /** The listening session. */
  target: Type.Object({ sessionKey: Type.String() }),
  mode: WatchMode,
  digest: Type.Optional(Type.Object({ everyMs: Type.Number(), maxItems: Type.Optional(Type.Number()) })),
  /** Automatically remove atomically after the first successful delivery. */
  once: Type.Optional(Type.Boolean()),
  /** Principal that created it (owner via config/command, or the agent of a session). */
  createdBy: Type.String(),
  createdAt: Type.Number(),
  /** Unix ms; absent = until removed. */
  expiresAt: Type.Optional(Type.Number()),
  note: Type.Optional(Type.String()),
});
export type Watch = Static<typeof Watch>;
