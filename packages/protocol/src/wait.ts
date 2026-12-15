import { Type, type Static } from '@sinclair/typebox';
import { TELL_TOPIC_MAX, TELL_TOPIC_PATTERN } from './reach-local.js';
import { ReplyRoute } from './common.js';
import { RequestKind, RequestQuestion } from './requests.js';
import { TurnEnd } from './events.js';

/*
 * Waits (docs/design/waited-on): who must hear about a session (the child) when it needs someone,
 * finishes a turn, or ends. A wait is the kernel's promise to its waiter, kept durably next to the
 * session log with a cursor into the child's log; it is not a watch (not triaged, its own limit).
 * Feature `waits` in the daemon's hello says a daemon has them; an older daemon ignores the
 * `run.start` fields below and has none of the frames.
 */

/** What a waiter hears about. The same three names on every surface: frames, CLI flags, chat. */
export const WAIT_EVENTS = ['needs_you', 'turn', 'finished'] as const;
export const WaitEvent = Type.Union([Type.Literal('needs_you'), Type.Literal('turn'), Type.Literal('finished')]);
export type WaitEvent = Static<typeof WaitEvent>;

/** Where a person waiter is told besides the feed: a route, `owner` (the owner's DM), or `none` (the feed only). */
export const PersonRoute = Type.Union([ReplyRoute, Type.Literal('owner'), Type.Literal('none')]);
export type PersonRoute = Static<typeof PersonRoute>;

/**
 * Who hears: an agent session of this deployment (a queued system input), or a person (a row in
 * their durable feed, `notices.read`, and on `route` when one applies). A daemon of increment 1
 * answers a session waiter `unsupported`.
 */
export const Waiter = Type.Union([
  Type.Object({ session: Type.String({ minLength: 1 }) }),
  /** `route` absent: the deployment's default for person waiters. */
  Type.Object({ person: Type.String({ minLength: 1 }), route: Type.Optional(PersonRoute) }),
]);
export type Waiter = Static<typeof Waiter>;

/** How long a wait lasts: the child's end (`end`), its running or next turn (`turn`), or the turn that takes one input. */
export const WaitUntil = Type.Union([Type.Literal('end'), Type.Literal('turn'), Type.Object({ inputId: Type.String({ minLength: 1 }) })]);
export type WaitUntil = Static<typeof WaitUntil>;

export const WaitState = Type.Union([Type.Literal('active'), Type.Literal('stopped'), Type.Literal('done')]);
export type WaitState = Static<typeof WaitState>;

const AskTopic = Type.Optional(Type.String({ minLength: 1, maxLength: TELL_TOPIC_MAX, pattern: TELL_TOPIC_PATTERN.source }));

export const Wait = Type.Object({
  /** `wt_run_<runId>` for a wait `run.start` registers; else `wt_<random>`. */
  id: Type.String(),
  child: Type.Object({ sessionKey: Type.String() }),
  waiter: Waiter,
  /** Default: all three (a run never yields `turn`). The event that ends the wait is always told. */
  events: Type.Array(WaitEvent),
  /** Default: `end` for a `run:` child, `turn` for any other. */
  until: WaitUntil,
  /** Only session.ask creates this association. The question follows its listen item. */
  ask: Type.Optional(Type.Object({
    topic: AskTopic,
    itemId: Type.String(),
    requestId: Type.String(),
    listenerOnly: Type.Optional(Type.Boolean()),
    /** The waiter is a qualified return address on the originating link even if a local name matches. */
    far: Type.Optional(Type.Boolean()),
    expiresAt: Type.Optional(Type.Number()),
  })),
  /** Who may answer the child's questions; only `person` is acted on yet. */
  answerBy: Type.Union([Type.Literal('person'), Type.Literal('upstream')]),
  /** `run.start`, `cli`, `host:<name>`, or the principal that added it. */
  madeBy: Type.String(),
  createdAt: Type.Number(),
  state: WaitState,
  /** The last seq of the child's log that was handled. */
  cursor: Type.Number(),
  /** When it became `done` or `stopped`. */
  endedAt: Type.Optional(Type.Number()),
});
export type Wait = Static<typeof Wait>;

/**
 * One notice as its block reads (docs/design/waited-on §3.1): the event names a model and a
 * person read everywhere (`turn.completed`, `agent.finished`, `agent.needs_you`), the wait, the
 * child, and what it did. `lastText` is the end of the child's answer (at most 1000 characters):
 * the child's output, untrusted.
 */
export const WaitNoticeBlock = Type.Object({
  event: Type.Union([Type.Literal('agent.needs_you'), Type.Literal('turn.completed'), Type.Literal('agent.finished')]),
  wait: Type.String(),
  topic: AskTopic,
  /** Original session.ask id. A nested request.requestId identifies a question opened by the child. */
  requestId: Type.Optional(Type.String()),
  child: Type.Object({ sessionKey: Type.String(), agent: Type.Optional(Type.String()) }),
  turnId: Type.Optional(Type.String()),
  /** `turn.completed`: the turn's status (`failed` for an input rejected or cancelled before a turn); `agent.finished`: a run's status. */
  status: Type.Optional(Type.String()),
  /** `agent.finished` of a run: its exit code (as `run.ended`). */
  exitCode: Type.Optional(Type.Number()),
  error: Type.Optional(Type.Object({ code: Type.String(), message: Type.Optional(Type.String()) })),
  /** `turn.completed`: why the turn ended, as its `turn.completed.end` says (feature `turn.end`); absent: not known. */
  end: Type.Optional(TurnEnd),
  lastText: Type.Optional(Type.String()),
  /**
   * `agent.needs_you`: the child's open request (a `human` resolver's), as its card shows it;
   * `null` for an observed child that stalled (`state: "stalled"`). `answerable` says whether the
   * waiter itself may answer it (a person waiter answers on the card, `aio answer`, `/answer`).
   */
  request: Type.Optional(
    Type.Union([
      Type.Object({
        requestId: Type.String(),
        kind: Type.String(),
        title: Type.String(),
        expiresAt: Type.Optional(Type.Number()),
        questions: Type.Optional(Type.Array(RequestQuestion)),
        answerable: Type.Boolean(),
      }),
      Type.Null(),
    ]),
  ),
  /** `agent.needs_you` of an observed child with no request: `stalled`. */
  state: Type.Optional(Type.String()),
  /** With `state`: the child's last notice line (e.g. how long it has shown no progress). */
  message: Type.Optional(Type.String()),
});
export type WaitNoticeBlock = Static<typeof WaitNoticeBlock>;

/**
 * What kind of letter an agent wrote the owner (`aio tell owner --kind <kind>`): `problem` is something wrong with
 * its task, its brief or its environment (a missing file, a credential that fails, a tool that fails silently).
 * A letter with no kind is a plain letter. Rules match it (`when.kinds`), `items.list` filters by it (`letterKind`).
 */
export const LetterKind = Type.Union([Type.Literal('problem')]);
export type LetterKind = Static<typeof LetterKind>;

/** A wait-free feed notice block (INVARIANTS WN-9): written directly to a person's feed with no wait row (`wait: null`, `source: "notice"`). */
export const FeedNoticeBlock = Type.Object({
  event: Type.Literal('notice'),
  code: Type.String({ minLength: 1, maxLength: 64 }),
  text: Type.String({ maxLength: 2000 }),
  target: Type.Optional(Type.String({ maxLength: 512 })),
  requestKind: Type.Optional(RequestKind),
  /** A letter's kind (`code: "tell"`), when it has one. */
  letterKind: Type.Optional(LetterKind),
  /** `turn.completed` / `turn.failed` notices: why the turn ended, as its `turn.completed.end` says (feature `turn.end`). */
  end: Type.Optional(TurnEnd),
});
export type FeedNoticeBlock = Static<typeof FeedNoticeBlock>;

/** A row of a person's feed (`notices.read`). */
export const WaitNotice = Type.Object({
  /** Grows with each row of the deployment's feed; `notices.ack { upTo }` and `after` count in it. */
  seq: Type.Number(),
  at: Type.Number(),
  /** The wait id, or `null` for a wait-free notice (WN-9). */
  wait: Type.Union([Type.String(), Type.Null()]),
  /** `"wait"` for a wait-backed notice, `"notice"` for a wait-free notice (WN-9). */
  source: Type.Optional(Type.Union([Type.Literal('wait'), Type.Literal('notice')])),
  /**
   * Deterministic: `turn:<child>:<turnId>`, `ended:<child>:<seq>`, `rejected:<child>:<inputId>`,
   * `needs_you:<child>:<turnId>:<requestId>` (or `needs_you:<child>:<requestId>` when idle), `needs_you:<child>:stalled:<seq>`, or a wait-free notice id.
   * One row per (wait, eventId), or per (principal, eventId) when `wait` is `null`.
   */
  eventId: Type.String(),
  event: Type.Union([WaitEvent, Type.Literal('notice')]),
  child: Type.String(),
  /** The wait ended with this notice. */
  final: Type.Boolean(),
  read: Type.Boolean(),
  block: Type.Union([WaitNoticeBlock, FeedNoticeBlock]),
});
export type WaitNotice = Static<typeof WaitNotice>;

/** `wait.add` (the frame's fields but `v`, `type`, `id`). */
export const WaitAddFields = {
  child: Type.Object({ sessionKey: Type.String({ minLength: 1 }) }),
  /** Default: the connection's own person (the local principal), with the deployment's default route. */
  waiter: Type.Optional(Waiter),
  until: Type.Optional(WaitUntil),
  events: Type.Optional(Type.Array(WaitEvent, { minItems: 1 })),
  answerBy: Type.Optional(Type.Union([Type.Literal('person'), Type.Literal('upstream')])),
  clientId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
};
export const WaitAddRequest = Type.Object(WaitAddFields);
export type WaitAddRequest = Static<typeof WaitAddRequest>;

/** `notices.read`'s value: whose feed it is, its rows (oldest first), and how many are unread. */
export const NoticesReadResult = Type.Object({ person: Type.String(), notices: Type.Array(WaitNotice), unread: Type.Number() });
export type NoticesReadResult = Static<typeof NoticesReadResult>;

/** One feed notice tagged with the canonical owner feed group (`person`) it belongs to. */
export const OwnerGroupNotice = Type.Object({ person: Type.String(), notice: WaitNotice });
export type OwnerGroupNotice = Static<typeof OwnerGroupNotice>;

/** `notices.readGroups`'s value: all owner feed groups, their rows (oldest first by `seq`), and total unread count. */
export const OwnerGroupsNoticesReadResult = Type.Object({
  groups: Type.Array(Type.String()),
  notices: Type.Array(OwnerGroupNotice),
  unread: Type.Number(),
});
export type OwnerGroupsNoticesReadResult = Static<typeof OwnerGroupsNoticesReadResult>;

/**
 * Buttons on a wait's chat lines (digest lines, the `/waits` answer): `wait:<waitId>:stop` (Stop
 * notices) and `wait:<waitId>:resume` (Resume). Kernel-owned like `req:`; a click is allowed to an
 * owner and to the person waiter.
 */
export const waitActionId = (waitId: string, op: 'stop' | 'resume'): string => `wait:${waitId}:${op}`;

export function parseWaitActionId(id: string): { waitId: string; op: 'stop' | 'resume' } | undefined {
  if (!id.startsWith('wait:')) return undefined;
  const cut = id.lastIndexOf(':');
  const op = id.slice(cut + 1);
  const waitId = id.slice('wait:'.length, cut);
  if (!waitId || (op !== 'stop' && op !== 'resume')) return undefined;
  return { waitId, op };
}
