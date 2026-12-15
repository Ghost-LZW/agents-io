import { Type, type Static } from '@sinclair/typebox';
import { Evidence, ReplyRoute, SentReplyCheck } from './common.js';
import { InboundEnvelope } from './inbound.js';
import { ItemSummary, Tier } from './events.js';

const MediaKind = Type.Union([Type.Literal('image'), Type.Literal('file'), Type.Literal('audio'), Type.Literal('video')]);

export const ChannelCaps = Type.Object({
  text: Type.Object({
    maxChars: Type.Number(),
    markdown: Type.Union([Type.Literal('none'), Type.Literal('basic'), Type.Literal('full')]),
  }),
  /** Can edit a sent message in place (needed for streaming cards). */
  edit: Type.Boolean(),
  /** Platform-native streaming; limits are configuration, never hard-coded. */
  nativeStream: Type.Optional(
    Type.Object({ minIntervalMs: Type.Number(), maxBytes: Type.Number(), ttlMs: Type.Optional(Type.Number()) }),
  ),
  buttons: Type.Boolean(),
  /** Media kinds the adapter can receive (`in`) and send (`out`). */
  media: Type.Object({ in: Type.Array(MediaKind), out: Type.Array(MediaKind) }),
  voiceOut: Type.Union([Type.Literal('none'), Type.Literal('tts'), Type.Literal('stream')]),
  threads: Type.Boolean(),
  approvals: Type.Union([Type.Literal('buttons'), Type.Literal('link'), Type.Literal('none')]),
  defaultTier: Tier,
  /** Identity evidence this adapter can supply. */
  evidence: Type.Array(Evidence),
  /** Can attach a sender identity (`SendOp.as`) to outbound messages and recover it on echo. */
  declaresSender: Type.Boolean(),
  /**
   * Anyone may write to the deployment here, with nothing in between deciding who can reach it
   * (mail: any address on the internet), so a message from someone the deployment does not know
   * is routine there, not a stranger to ask the owner about: the stranger approval module
   * (`policy.strangers: "ask"`) leaves this channel's messages as routed. Default false.
   */
  openInbox: Type.Optional(Type.Boolean()),
  /**
   * Every sender on this channel is another party's agent, authenticated by the channel (the
   * agent mailbox: a pal's token): never a person and never a mapped member, whatever the identity
   * maps or the embedder's `Policy.identify` say. The ingress applies it after `identify`: with
   * `declaresSender`, a sender's `declared` becomes its principal (labels `agent`; null without
   * one), it is never `self`, and its `cause` is taken with basis `declared` when the evidence is
   * `platform_signed` or `dkim_pass` (INVARIANTS ID-7). Default false.
   */
  agentSenders: Type.Optional(Type.Boolean()),
  /**
   * How replies on this channel are best paced, as the adapter recommends (core-slimming G1:
   * the gateway reads this instead of knowing the adapter). A channel entry's `openDelayMs` /
   * `previewDelayMs` override the delays. Read when a session's compositor is made, so a
   * bridge's pacing applies once its hello has arrived. Absent: the first message opens at
   * once and carries a Stop control.
   */
  pacing: Type.Optional(
    Type.Object({
      /** Hold a turn's first message this long (ms); a quick answer then arrives whole. */
      openDelayMs: Type.Optional(Type.Number()),
      /** Show the process preview (`previewProgress`) after this delay, before the first message. */
      previewDelayMs: Type.Optional(Type.Number()),
      /** Answer text does not open the first message before `openDelayMs`. */
      holdAnswerUntilOpen: Type.Optional(Type.Boolean()),
      /**
       * When the delay is above 0 and expires, wait for answer text instead of opening an empty card
       * (the preview shows the turn meanwhile). Only for an adapter with `previewProgress`; a JSONL
       * bridge has none, so its peer's is ignored.
       */
      requireAnswerToOpen: Type.Optional(Type.Boolean()),
      /**
       * With a delay above 0: the first message opens at the turn's first tool call, or once the
       * delay expired with something to show (a tool, thinking or answer text), and lists the steps
       * until the answer streams in; wins over `requireAnswerToOpen`. A channel entry's
       * `openOnProcess` overrides it (a module channel that edits its message into the answer sets it there).
       */
      openOnProcess: Type.Optional(Type.Boolean()),
      /**
       * A Stop control on the streaming reply (default true); off where the preview carries it. Only
       * an adapter with `previewProgress` can turn it off; a JSONL bridge's peer cannot.
       */
      interruptButton: Type.Optional(Type.Boolean()),
    }),
  ),
  /**
   * Platform-enforced outbound deduplication by `SendOp.operationId` across process restarts.
   * When present with `windowMs > 0`, the host outbox may safely replay an in-flight `send()` once
   * after a crash under the exact same `operationId` while `now - startedAt <= windowMs`.
   * Absent: the channel cannot guarantee cross-restart deduplication; interrupted sends settle as
   * `unknown` without resending.
   */
  outboundDedup: Type.Optional(
    Type.Object({
      windowMs: Type.Number(),
    }),
  ),
});
export type ChannelCaps = Static<typeof ChannelCaps>;

/** One entry of a turn's visible process, in the order it happened. */
export const ProgressStep = Type.Union([
  /** Model thinking (reasoning stream); `done` once the block closed. */
  Type.Object({ kind: Type.Literal('reasoning'), id: Type.String(), text: Type.String(), done: Type.Boolean() }),
  /** Interim assistant text between tool calls (commentary), not the final answer. */
  Type.Object({ kind: Type.Literal('narration'), id: Type.String(), text: Type.String() }),
  Type.Object({
    kind: Type.Literal('tool'),
    itemId: Type.String(),
    type: ItemSummary.properties.type,
    title: Type.String(),
    status: ItemSummary.properties.status,
    inputSummary: Type.Optional(Type.String()),
    resultPreview: Type.Optional(Type.String()),
    isError: Type.Optional(Type.Boolean()),
    parentItemId: Type.Optional(Type.String()),
  }),
]);
export type ProgressStep = Static<typeof ProgressStep>;

/**
 * Structured view of one turn for ends that render process natively (a CoT
 * bubble, collapsible panels). Ends that cannot, use the flat text/sections.
 * Always cumulative: each update replaces the previous view.
 */
export const ProgressView = Type.Object({
  turnId: Type.String(),
  status: Type.Union([
    Type.Literal('running'),
    Type.Literal('requires_action'),
    Type.Literal('completed'),
    Type.Literal('interrupted'),
    Type.Literal('failed'),
    Type.Literal('ambiguous'),
  ]),
  headline: Type.Optional(Type.String()),
  steps: Type.Array(ProgressStep),
  plan: Type.Optional(
    Type.Array(
      Type.Object({
        text: Type.String(),
        status: Type.Union([Type.Literal('pending'), Type.Literal('in_progress'), Type.Literal('completed')]),
      }),
    ),
  ),
  /** Answer text so far; final when `answerFinal`. */
  answer: Type.String(),
  answerFinal: Type.Boolean(),
  /**
   * `answer` (and, once the turn ended, the message's `text`) is the turn's final answer: its
   * harness's final `text.snapshot`, in a turn that has not ended or that completed (or a line of
   * the compositor's own, e.g. where a moved turn went). Absent: there is none — they are text so
   * far, which can be what the model said before a tool call; a turn that failed, was interrupted
   * or has an unknown outcome has none, even with a final snapshot (an idle-deadline stop's is what
   * it said so far and a notice, HC-8). An end that shows only answers says how the turn ended.
   */
  finalAnswer: Type.Optional(Type.Boolean()),
  startedAt: Type.Optional(Type.Number()),
  endedAt: Type.Optional(Type.Number()),
});
export type ProgressView = Static<typeof ProgressView>;

/** Channel-neutral message. Adapters render it into their native format. */
export const RenderedMessage = Type.Object({
  text: Type.String(),
  sections: Type.Optional(
    Type.Array(
      Type.Object({
        kind: Type.Union([Type.Literal('body'), Type.Literal('details'), Type.Literal('status'), Type.Literal('footer')]),
        text: Type.String(),
        collapsed: Type.Optional(Type.Boolean()),
      }),
    ),
  ),
  /** Clicks come back as inbound `event` content with name `action` and data `{ actionId, messageId }`. */
  actions: Type.Optional(
    Type.Array(
      Type.Object({
        id: Type.String(),
        label: Type.String(),
        style: Type.Optional(Type.Union([Type.Literal('primary'), Type.Literal('danger')])),
      }),
    ),
  ),
  attachments: Type.Optional(
    Type.Array(Type.Object({ ref: Type.String(), mime: Type.String(), name: Type.Optional(Type.String()) })),
  ),
  link: Type.Optional(Type.Object({ label: Type.String(), url: Type.String() })),
  /** Plain spoken form for voice ends. */
  spokenText: Type.Optional(Type.String()),
  /** Structured process of the turn this message renders, for native process UIs. */
  progress: Type.Optional(ProgressView),
  /** Bind @ references in an explicitly composed body when the channel supports it.
   * Absent on generated replies and transcripts, which can quote arbitrary text. */
  resolveMentions: Type.Optional(Type.Boolean()),
  /** Escape hatch for native rich content (e.g. a full card JSON). */
  channelData: Type.Optional(Type.Unknown()),
});
export type RenderedMessage = Static<typeof RenderedMessage>;

export const SendOp = Type.Object({
  /** Idempotency key: the same operationId must never produce two platform messages. */
  operationId: Type.String(),
  /** Skip only if this account explicitly replied to the exact quoted message. */
  ifUnanswered: Type.Optional(Type.Boolean()),
  /** Sender identity to attach (e.g. `runner:x/run:y`). Required when caps.declaresSender. */
  as: Type.Optional(Type.String()),
  /**
   * With `as`: where this agent-authored message sits in a chain of agent messages — the
   * hop it has at a recipient and an opaque chain id. An adapter that can carry it
   * out-of-band (mail: `X-Agents-IO-Hop`) may; never in the text. Others ignore it.
   */
  cause: Type.Optional(Type.Object({ hop: Type.Integer({ minimum: 1 }), chain: Type.String() })),
  /**
   * True when the host's outbox is replaying an in-flight delivery after a restart (`Outbox.recoverAsync`).
   * Adapters with non-deduplicated auxiliary side effects (e.g. separate thinking bubbles or caching a
   * newly created card entity under a deduplicated `message_id`) must suppress those side effects and
   * verify or defer entity adoption so subsequent `edit`/`finalize` targets the platform's real entity.
   */
  replay: Type.Optional(Type.Boolean()),
});
export type SendOp = Static<typeof SendOp>;

export const SendResult = Type.Object({
  /** Guarded sends report `checked` or, if history was unavailable, `unverified` after a successful write. */
  replyCheck: Type.Optional(SentReplyCheck),
  /** The editable message (the last part when the adapter split a long message). */
  providerMessageId: Type.Optional(Type.String()),
  /** All platform messages produced, in order, when split. */
  providerMessageIds: Type.Optional(Type.Array(Type.String())),
  /** The platform thread (topic) the message is in, when the platform says (Lark `thread_id`). */
  providerThreadId: Type.Optional(Type.String()),
  /** Canonical platform conversation id when the target was a user handle or alias. */
  providerConversationId: Type.Optional(Type.String()),
  /**
   * When the target was a user handle (a direct conversation named by the person): that person as this channel's
   * inbound envelopes name them (`InboundEnvelope.sender.channelUserId`, so the identity maps know them), and their
   * name, as far as the adapter knows. A Lark open_id target is reported by the person's union_id.
   */
  providerPerson: Type.Optional(Type.Object({ channelUserId: Type.String(), displayName: Type.Optional(Type.String()) })),
});
export type SendResult = Static<typeof SendResult>;

/**
 * Who a channel account is on its platform (`ChannelAdapter.profile`): the bot or person the deployment sends and
 * receives as there, as the platform has it now (a Lark app's name, avatar and open_id from `/bot/v3/info`). What a
 * client shows for the account; the config's `account` stays the id and the fallback.
 */
export const ChannelProfile = Type.Object(
  {
    /** Its name on the platform. */
    displayName: Type.Optional(Type.String()),
    /** An https URL of its avatar image. */
    avatarUrl: Type.Optional(Type.String()),
    /** Its own user id on the platform (a Lark bot's open_id, the user id an account is signed in as). */
    userId: Type.Optional(Type.String()),
  },
  { additionalProperties: true },
);
export type ChannelProfile = Static<typeof ChannelProfile>;

/** What `ChannelAdapter.createConversation` makes. */
export interface ConversationSpec {
  operationId: string;
  name: string;
  description?: string;
  owner?: string;
  members: string[];
}

/** Host-provided blob storage, so adapters never inline large payloads. */
export interface BlobStore {
  put(bytes: Uint8Array, meta: { mime: string; name?: string }): Promise<string>;
  get(ref: string): Promise<{ bytes: Uint8Array; mime: string; name?: string }>;
}

/** What `ChannelContext.emit` answers. */
export interface EmitResult {
  accepted: boolean;
  inputId?: string;
  /** Outcome of a direct card action; the adapter may give immediate click feedback. */
  actionResult?: { ok: boolean; reason?: string; message?: string };
  /** With `accepted: false`: why. */
  error?: string;
  /** With `accepted: false`: this envelope will never be accepted (confirming it loses nothing the host would take). */
  permanent?: boolean;
}

export interface ChannelContext {
  /** Retained host queue reference for this registration and envelope id, across all targets. */
  wasQueued?(id: string): boolean;
  account: string;
  config: unknown;
  signal: AbortSignal;
  /** Absent when the host has no blob store; adapters then emit platform refs only. */
  blobs?: BlobStore;
  /**
   * Hand one inbound message to the host. Resolves once the host has durably accepted it
   * (`accepted: true`); only then may the adapter confirm it to the platform (ack, checkpoint).
   * `accepted: false` without `permanent` means "not taken now" (e.g. the daemon is stopping):
   * treat it like a throw, do not confirm, let the platform or a retry bring it again (IN-7).
   * `permanent: true` means it will never be taken (an invalid envelope): retrying is pointless.
   */
  emit(env: InboundEnvelope): Promise<EmitResult>;
  log(level: 'debug' | 'info' | 'warn' | 'error' | 'fatal', msg: string, data?: unknown): void;
}

/**
 * A channel adapter. In-process adapters implement this interface; out-of-process
 * adapters speak the equivalent JSONL frames (see wire.ts).
 */
/** How an inbound message's handling stands (`ChannelAdapter.acknowledge`). */
export type AckState = 'working' | 'done' | 'failed' | 'none';

/** Which earlier messages `ChannelAdapter.history` is asked for: the thread an input is in, or the most recent of its chat. */
export type HistoryScope = 'thread' | 'chat';

export interface ChannelAdapter {
  readonly id: string;
  /**
   * Implements SendOp.ifUnanswered in send, including deduplicated replays.
   * Only an exact match throws an Error with retryable=false and replyCheck='already_replied'.
   * If history is unavailable, send normally. Write failures remain send errors.
   */
  readonly supportsReplyCheck?: boolean;
  caps(account: string): ChannelCaps;
  /** Runs until ctx.signal aborts. Must reconnect on its own and never throw for transient errors. */
  start(ctx: ChannelContext): Promise<void>;
  send(route: ReplyRoute, msg: RenderedMessage, op: SendOp): Promise<SendResult>;
  /** Cosmetic process preview before the first reply message; `final` settles it if the turn ends early. */
  previewProgress?(route: ReplyRoute, progress: ProgressView, final: boolean): Promise<void>;
  edit?(route: ReplyRoute, providerMessageId: string, msg: RenderedMessage, op: SendOp & { sequence: number }): Promise<void>;
  finalize?(route: ReplyRoute, providerMessageId: string, msg: RenderedMessage): Promise<void>;
  retract?(route: ReplyRoute, providerMessageId: string, outcome: string): Promise<void>;
  speak?(route: ReplyRoute, utterance: { text: string; interruptible: boolean }): Promise<void>;
  typing?(route: ReplyRoute, on: boolean): Promise<void>;
  /**
   * Mark an inbound message with how its handling stands (e.g. a reaction on it): `working` once
   * it is taken, then `done` or `failed`, or `none` to take the mark away (the reply says enough).
   * Cosmetic: the adapter swallows its own failures.
   */
  acknowledge?(route: ReplyRoute, messageId: string, state: AckState): Promise<void>;
  /**
   * Earlier messages of the conversation `env` (an input addressed to the agent) came from
   * (CHANNELS §1c): `thread` = the thread it is in, `chat` = the most recent of its chat. The
   * gateway asks only when it will use them (a thread; a chat whose session has dispatched
   * nothing yet), keeps those the session does not have yet, and records them as context
   * ahead of `env`. Envelopes of this channel and account, oldest first, all sent before `env`
   * and without it; content as `emit` would carry it, except that attachments may stay
   * platform refs. Resolves [] when off or not possible; never rejects for platform errors
   * (a missing permission, a timeout): the message goes on without history.
   */
  history?(env: InboundEnvelope, scope: HistoryScope): Promise<InboundEnvelope[]>;
  /**
   * Create a conversation with the bot in it (a Lark group): `members` and `owner` are channel
   * user ids of this channel. Resolves with its id. `operationId` must never make two (the
   * platform's dedup where it has one). Rejects for platform errors (a missing permission).
   */
  createConversation?(account: string, spec: ConversationSpec): Promise<{ conversationId: string }>;
  /**
   * Who `account` is on the platform now (`ChannelProfile`), read from the platform. The host asks once the channel
   * started and again every so often, keeps the last answer (across restarts too) and shows it wherever the account
   * is named; a rejection or `undefined` keeps what it had. Never asked for anything else: no routing or identity
   * decision reads it.
   */
  profile?(account: string): Promise<ChannelProfile | undefined>;
  /** After restart: is a previously sent (streaming) message still editable? */
  reconcile?(route: ReplyRoute, providerMessageId: string): Promise<'alive' | 'gone'>;
  /**
   * Open a live media endpoint (decision 11), e.g. join a meeting: `target` is the
   * channel's own (a meeting number…). The harness answers the endpoint's offer;
   * media then flows between them, never through the gateway.
   */
  openLive?(account: string, target: string): Promise<LiveEndpoint>;
  /**
   * The route a live on `target` would have (`LiveEndpoint.route`), without opening it,
   * so `live_join` can ask `Policy.outbound` before anything is joined. Without it the
   * gateway checks the opened endpoint's route and closes the endpoint when it is denied.
   */
  liveRoute?(account: string, target: string): ReplyRoute;
  /** Release resources (called once, at daemon shutdown, after `start`'s signal aborted). */
  close?(): Promise<void>;
}

/** Still-image encodings a frames transport carries video in. */
export type LiveVideoEncoding = 'image/jpeg' | 'image/png' | 'image/webp';

/** One frame of a frames live: mono PCM16LE audio at the transport's rate, or one still image. */
export type LiveFrame = { kind: 'audio'; pcm: Uint8Array } | { kind: 'video'; data: Uint8Array; mimeType: LiveVideoEncoding };

/** Frames in from the far side, frames out to it. */
export interface LiveMedia {
  readonly frames: AsyncIterable<LiveFrame>;
  send(frame: LiveFrame): void;
}

/** The audio and (optional) video formats of a frames transport. */
export interface LiveFramesFormat {
  audio: { encoding: 'pcm16'; rate: number };
  video?: { encodings: LiveVideoEncoding[] };
}

export type LiveOffer = { type: 'webrtc'; sdp: string } | ({ type: 'frames' } & LiveFramesFormat);

/** A live media peer a channel opened (`ChannelAdapter.openLive`). */
export interface LiveEndpoint {
  /** Channel-side id (e.g. the meeting participant). */
  readonly id: string;
  /** What was joined, for the log and the agent (e.g. "meeting 490437292"). */
  readonly title: string;
  /** Where the live happens, as a route (transcripts and provenance name it). */
  readonly route: ReplyRoute;
  /** WebRTC: the harness answers the SDP. Frames: media flows as `LiveFrame`s through `media`. */
  readonly offer: LiveOffer;
  /** A frames endpoint's media: `frames` is what the far side captured, `send` plays to the far side. */
  readonly media?: LiveMedia;
  /** Hand the harness's answer to the far side (webrtc only). */
  answer?(sdp: string): Promise<void>;
  /** Leave. Idempotent. */
  close(reason: string): Promise<void>;
  /** Resolves with a reason when the far side ends it (left, removed, meeting over), or after `close`. */
  readonly ended: Promise<string>;
  /**
   * Optional: who was speaking at `atMs` (Unix ms, when the harness reported a delegation),
   * as the channel knows it (its active-speaker signal). The harness's voice side reports no
   * speaker (Codex realtime's `handoff_request` carries only the transcript), so this is the
   * only source of a delegation's sender (decision 11 amendment). Answer the participant whose
   * utterance ended last at or before `atMs`; answer `undefined` when the channel cannot tell,
   * or when more than one person spoke in the window it would attribute (fail closed: unknown
   * speaker → restricted). The gateway caps `evidence` like an inbound envelope's (the
   * channel entry's grant ∩ caps) and identifies the speaker with `Policy.identify`.
   */
  speaker?(atMs: number): LiveSpeaker | undefined;
}

/** A live's active speaker, in the channel's own identity namespace (`LiveEndpoint.speaker`). */
export interface LiveSpeaker {
  /** Same namespace as `InboundEnvelope.sender.channelUserId` of this channel. */
  channelUserId: string;
  /** What the channel can prove about this attribution (`platform_signed` only if the platform says who spoke). */
  evidence: Evidence;
  displayName?: string;
  isBot?: boolean;
}

/** Passed to a channel plugin's factory. */
export interface ChannelFactoryInit {
  /** The config entry's `account` (default `default`). */
  account: string;
  /** The config entry's `config`, `env:NAME` values substituted; `undefined` when absent. */
  config: unknown;
  /** Daemon log, prefixed with the channel. */
  log(level: 'debug' | 'info' | 'warn' | 'error' | 'fatal', msg: string, data?: unknown): void;
}

/**
 * What a channel plugin module exports (as `createChannel`, or as default), for a
 * `{ "type": "module" }` channel entry. Runs in the daemon's process; a rejection
 * or a throw fails the daemon's start. The adapter then gets the usual
 * `ChannelContext` (with the blob store) in `start`.
 */
export type ChannelFactory = (init: ChannelFactoryInit) => ChannelAdapter | Promise<ChannelAdapter>;
