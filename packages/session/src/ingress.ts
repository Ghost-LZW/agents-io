import { createHash } from 'node:crypto';
import {
  InboundEnvelope,
  errors,
  parseInputSource,
  restoreEach,
  routeKey,
  type Command,
  type ContentBlock,
  type DecisionKind,
  type Decision,
  type EmitResult,
  type InputRecord,
  type InputSource,
  type ChannelCaps,
  type Evidence,
  type HistoryScope,
  type Origin,
  type ReplyRoute,
  type RestoreFailure,
  type Tier,
  type SessionLaunch,
  type SessionScope,
  type InboundItem,
  type InputCause,
} from '@agents-io/protocol';
import { causeFrom, type ProducingTurn } from './loop-guard.js';
import { channelRefOf, type HostQueue } from './host-queue.js';
import type { Hub } from './hub.js';
import type { CommandResult, Lane, LookupExpiredRequest } from './lane.js';
import { conversationRouteKey, withDefaults, type FullPolicy, type SessionPolicy } from './policy.js';
import { Router, RouterError, actionIdOf as routedActionIdOf, defaultBindings, sourceOf, type Explanation, type RouteDelivery } from './router.js';
import type { TopicRecord } from './topics.js';
import { contentText, type WatchDelivery, type WatchDispatcher } from './watch.js';
import { parseQuestionActionId, questionFormAnswer } from './question.js';

const ACTION_PREFIX = 'req:';

/** Action id the compositor puts on approval buttons: `req:<requestId>:<decisionKind>`. */
export function actionId(requestId: string, kind: DecisionKind): string {
  return `${ACTION_PREFIX}${requestId}:${kind}`;
}

export function parseActionId(id: string): { requestId: string; kind: 'allow_once' | 'allow_session' | 'deny' } | undefined {
  if (!id.startsWith(ACTION_PREFIX)) return undefined;
  const cut = id.lastIndexOf(':');
  const kind = id.slice(cut + 1);
  const requestId = id.slice(ACTION_PREFIX.length, cut);
  if (!requestId || (kind !== 'allow_once' && kind !== 'allow_session' && kind !== 'deny')) return undefined;
  return { requestId, kind };
}

const STOP_PREFIX = 'turn:';
const STOP_SUFFIX = ':interrupt';

/** Action id of a stop button on a turn's card: `turn:<turnId>:interrupt`. A click becomes an `interrupt` command. */
export function interruptActionId(turnId: string): string {
  return `${STOP_PREFIX}${turnId}${STOP_SUFFIX}`;
}

export function parseInterruptActionId(id: string): { turnId: string } | undefined {
  if (!id.startsWith(STOP_PREFIX) || !id.endsWith(STOP_SUFFIX)) return undefined;
  const turnId = id.slice(STOP_PREFIX.length, id.length - STOP_SUFFIX.length);
  return turnId ? { turnId } : undefined;
}

/**
 * Thrown by `IngressOptions.lanes` when a session must not take input at all,
 * e.g. `agent_unavailable`: the agent it is pinned to is gone. Ingress answers
 * the delivery with `{ ok: false, reason: code }`, marks it in the explanation and
 * calls `onUnavailable`; any other error from `lanes` propagates.
 */
export class LaneUnavailableError extends Error {
  override name = 'LaneUnavailableError';
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface IngressOptions {
  policy?: SessionPolicy;
  /**
   * Lane for a session key; the host decides how lanes are created and kept.
   * `agent` is the binding's target agent (a named run configuration), absent for
   * watch deliveries and legacy admits. `launch` is a callout answer's launch for
   * the session (decision 7), already checked by the router's `launches`; the host
   * pins it when the lane is created. Throws `LaneUnavailableError` to refuse.
   */
  lanes: (sessionKey: string, agent?: string, launch?: SessionLaunch) => Lane | Promise<Lane>;
  /**
   * Feature `session.role.address` (SI-12): a delivery for a binding's `session: { role }` that no live session holds
   * (its session key is the role address `role:<label>`): the host holds it for the role until one does. Without it
   * the delivery is refused (`no_role_holder`). Never opens a session named after the role.
   */
  holdForRole?: (a: { role: string; on: RouteDelivery['on']; env: InboundEnvelope; origin: Origin; input: InputRecord }) => Promise<{ ok: true; itemId?: string } | { ok: false; code: string; message: string }> | { ok: true; itemId?: string } | { ok: false; code: string; message: string };
  /**
   * A table delivery was refused by `lanes` (`LaneUnavailableError`): tell the
   * session and, for a `dispatch` delivery, the route (a `context` delivery was never
   * addressed to the agent, so nothing is said there). Errors it throws are
   * reported to `onReplyError`.
   */
  onUnavailable?: (a: { sessionKey: string; agent?: string; on: RouteDelivery['on']; code: string; message: string; input: InputRecord }) => Promise<void> | void;
  /**
   * The binding tables. Default: a router with `defaultBindings({ agent: "default" })`
   * (bare route-key sessions) over `watches`, or — when the policy sets the
   * legacy `Policy.admit` — no table at all, so `admit` decides.
   */
  router?: Router;
  /** Where `on: "host"` inputs go. Without one they are only logged (`onHostUnavailable`). */
  hostQueue?: HostQueue;
  /**
   * The hub the lanes write to. When given, approval and stop clicks go to the
   * session that owns the request or turn (`Hub.locate`), not to the click's
   * conversation (card callbacks often carry another conversation kind, no thread).
   */
  hub?: Pick<Hub, 'locate' | 'snapshot'>;
  /**
   * Input ids. Default: derived from `(channel, account, envelope id)` ({@link envelopeInputId}),
   * so a redelivery of the same message (also after a restart, or after a partial fan-out)
   * is the same input and the lanes, which keep the ids their session log admitted, answer
   * it as a duplicate (IN-5). An embedder giving its own ids takes that over.
   */
  newId?: (prefix: string) => string;
  /**
   * Rewrite a routed envelope before it becomes an input, e.g. turn a click on
   * an `ask_choice` button (or a numbered reply) into a `choice` event for the
   * session that asked. Applies to the strongest table delivery (not to watch
   * deliveries). Return undefined to leave it unchanged.
   */
  rewrite?: (args: { env: InboundEnvelope; origin: Origin; sessionKey: string }) => InboundRewrite | undefined | Promise<InboundRewrite | undefined>;
  /**
   * A click on a button the embedder owns (not an approval or stop button), before routing,
   * with the stamped origin. A result means it was handled and nothing is routed; undefined
   * routes it as usual (`actionPrefix` rules).
   */
  onAction?: (a: { actionId: string; env: InboundEnvelope; origin: Origin }) => Promise<IngressResult | undefined> | IngressResult | undefined;
  /**
   * Optional plain-text reply intercept (e.g. numbered channel replies to open feed requests),
   * invoked right after `actionClick` and `onAction` and before router dispatch when
   * `env.admission !== "drop"`, `!origin.self`, and `clickOf === undefined`.
   */
  onTextReply?: (a: { env: InboundEnvelope; origin: Origin }) => Promise<IngressResult | undefined> | IngressResult | undefined;
  /**
   * An input no table rule dispatched and no host took (dropped, or only recorded as context).
   * The embedder may still act on it, e.g. ask the owner about a stranger's message. Errors it
   * throws go to `onReplyError`.
   */
  onUndispatched?: (a: { env: InboundEnvelope; origin: Origin; input: InputRecord }) => Promise<void> | void;
  /**
   * A `/command` addressed to a session (the primary delivery is a dispatch), before topic
   * commands and before it reaches the lane. A result means it was handled (the embedder
   * answered on the route); undefined delivers it as usual (an unknown command is plain text).
   */
  onCommand?: (a: { name: string; args: string; env: InboundEnvelope; origin: Origin; input: InputRecord; delivery: RouteDelivery }) => Promise<{ ok: boolean; reply: string } | undefined>;
  /** How many envelope ids to remember for dedup (default 10 000). */
  dedupWindow?: number;
  /** Watches: delivered through when a watch rule wins a session, and the digest machinery of `on: "digest"` rules. */
  watches?: WatchDispatcher;
  onWatchError?: (err: unknown) => void;
  /** A `host` rule matched but there is no `hostQueue`. */
  onHostUnavailable?: (args: { inputId: string; bindingId: string }) => void;
  /** Logger for per-row restore failures (e.g. corrupt deferred inbound rows). */
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void;
  /** Callback for per-row restore failures during startup recovery. */
  onRestoreFailure?: (failure: RestoreFailure) => void;
  /**
   * Capabilities of the adapter that renders replies to a route, and the tier it renders
   * at (default `caps.defaultTier`). When given, inputs with a reply route carry a
   * `reply` summary in channelContext (see {@link replySummary}).
   */
  replyCaps?: (channel: string, account: string) => { caps: ChannelCaps; tier?: Tier } | undefined;
  /**
   * Sends the short system reply to a topic command (`/new`, `/topics`, `/switch`) on
   * the route it came from (`sessionKey`: the topic session now current, where the delivery
   * is recorded); `operationId` is stable per command input. Without it the
   * command still acts, the reply is only in the result.
   */
  systemReply?: (a: { route: ReplyRoute; text: string; operationId: string; sessionKey: string; inputId?: string }) => Promise<void>;
  /**
   * `/new --on <machine> --cwd <dir> --harness <target> --model <name> --effort <e> [title]`
   * (feature `session.create.place`): check where the new topic's session runs before the topic is
   * made, with the same checks and codes as `session.create`. Answers `{ reply }` to refuse (one
   * line, nothing made) or to answer `/new --on` alone (the machines), else `apply`, which pins
   * the new topic's session there and says where in one line. Absent: the flags are refused.
   */
  placeTopic?: (a: { agent: string; origin: Origin; flags: NewTopicFlags; title?: string }) => Promise<{ reply: string; listed?: boolean } | { apply(sessionKey: string): string }>;
  /**
   * One line added to inputs routed to a conversation's current topic
   * (`channelContext.topicTools`), telling the model how to move between topics, e.g.
   * `TOPIC_TOOLS_HINT` when the agent has the session_* output tools. A function picks
   * it per target agent (undefined: none). Without it the input only names its topic.
   */
  topicHint?: string | ((agent: string | undefined) => string | undefined);
  onReplyError?: (err: unknown) => void;
  /**
   * The outbound index (docs/design/agent-messaging §4.3.3): the turn of this deployment
   * that sent the platform message `(channel, messageId)`, if one did. A hit on an
   * authenticated envelope (`platform_signed` / `dkim_pass`) is this deployment's own
   * message back: `self`, from that turn's agent, with a `recovered` cause — whatever
   * account received it, so sibling bots need no `selfAccounts` entry.
   */
  recover?: (channel: string, messageId: string) => ProducingTurn | undefined;
  /**
   * Earlier messages of the conversation (`ChannelAdapter.history` of the channel that emitted
   * `env`), for a channel message dispatched to a session (CHANNELS §1c): asked for `thread` when
   * it is in a thread, for `chat` when it is in a group chat whose session has dispatched nothing
   * yet. Each is stamped like an inbound message (identified, evidence at most the trigger's, no
   * declared sender, this deployment's own messages recognised by `recover` and those of the
   * receiving session left out) and recorded in that session as context ahead of the trigger;
   * the session drops those it already has (`Lane.history`). A rejection or a bad envelope only
   * costs the history (`onHistoryError`), never the message.
   */
  history?: (env: InboundEnvelope, scope: HistoryScope) => Promise<InboundEnvelope[]>;
  /** Fetching or recording history for a dispatched message failed; the message went on without it. */
  onHistoryError?: (err: unknown, a: { sessionKey: string; scope: HistoryScope; inputId: string }) => void;
  /**
   * The backend that sent the message a click is on, if one did (asked for clicks only). Such a
   * click belongs to that backend (PB-1): it is not parsed as an approval, stop or question
   * button, not handed to `onAction` or `onUndispatched`, and only rules `to` that backend
   * can take it (`Router.route`'s `clickOf`). Without this no rule naming a backend takes a click.
   */
  clickOwner?: (env: InboundEnvelope) => string | undefined;
  /**
   * The backends whose `deliver` sent the platform message `(channel, messageId)`, if any did (the
   * daemon's outbound records; empty: nobody's). An authenticated envelope (`platform_signed` /
   * `dkim_pass`) that is not a click and whose id, or whose `revisionOf`, is such a message is that
   * message handed back by the channel (PB-8), not somebody speaking: it is stamped `self` with no
   * principal, whatever the identity map says of the account, and routed as a self input that no
   * rule `to` one of those backends takes (`Router.route`'s `echoOf`). Asked after `recover` (a
   * message a turn sent is that turn's, ID-8), by message id only: never by what the message says.
   */
  deliveredBy?: (channel: string, messageId: string) => readonly string[];
  /**
   * PB-8, the echo whose delivery is not on record yet: the backends that have a `deliver` in
   * flight into the conversation `env` is of (so `deliveredBy` cannot answer for that message yet),
   * each with a promise that resolves once those delivers have settled. Asked in the same step as
   * `deliveredBy`, for an envelope that could be an echo and is not known as one. The queue entry
   * of a rule `to` such a backend is then not appended but set aside (`HostQueue.defer`); once
   * `settled` it is dropped if `deliveredBy` now names that backend for the message, else appended.
   * Every other rule takes the input at once, as the ordinary message it is as far as anyone knows.
   */
  echoPending?: (env: InboundEnvelope) => readonly { backend: string; settled: Promise<void> }[];
  /** A queue entry set aside for `echoPending` was dropped as its backend's own echo, or queued after all (logging). */
  onEchoSettled?: (a: { inputId: string; channel: string; messageId: string; to: string; outcome: 'own_echo' | 'queued' }) => void;
  /**
   * Effective title of a topic session when shown in `conversation` (`/topics`, `/switch`, SI-2),
   * honouring explicit session renames (and U20 for checked conversations). Falls back to `topic.title`.
   */
  titleOf?: (sessionKey: string, conversation: string) => Promise<string | undefined> | string | undefined;
  /** Settling a set-aside queue entry failed (the queue is closed): it stays set aside for `resolveDeferred`. */
  onEchoError?: (err: unknown) => void;
  /** Look up an expired-parked request so stale `req:` / `ask:` clicks return `request_expired` + `resumeHint`. */
  lookupExpiredRequest?: LookupExpiredRequest;
}

/**
 * PB-8: whether `env` could be recognised as a message of ours handed back, were its id on record:
 * its sender's evidence (as `source` caps it, when given) is enough to trust the id, and it is not
 * a click. An envelope that fails this is never an echo, whatever is delivered meanwhile.
 */
export function mayBeEcho(env: InboundEnvelope, source?: Pick<EmitSource, 'evidence'>): boolean {
  const evidence = env.sender.evidence;
  if (!RECOVERABLE.includes(evidence) || (source && !source.evidence.includes(evidence))) return false;
  return routedActionIdOf(env) === undefined;
}

/** Evidence an envelope needs before its message id is trusted to name our own message (a forged copy of a mail Message-ID is not). */
const RECOVERABLE: readonly Evidence[] = ['platform_signed', 'dkim_pass'];

export interface InboundRewrite {
  /** Deliver to this session instead (the one that asked the question). */
  sessionKey?: string;
  content?: ContentBlock[];
}

/** What happened at one target session. */
export interface DeliveryOutcome {
  bindingId: string;
  source: RouteDelivery['source'];
  on: RouteDelivery['on'];
  sessionKey: string;
  agent?: string;
  inputId?: string;
  result?: CommandResult;
  /** Watch and digest deliveries: what the watch machinery did. */
  watch?: WatchDelivery;
  /** The session refused it before it reached a lane (`LaneUnavailableError`). */
  unavailable?: { code: string; message: string };
}

/**
 * The configured channel instance an envelope was emitted by, as the caller (the
 * daemon) knows it — not as the envelope says. Passed to `Ingress.accept`, it binds
 * the envelope to that instance (channel-stamping, decision 13):
 * - `env.channel` / `env.account` (and the reply route's, when there is one) must be
 *   this channel and account, else the envelope is refused (`SOURCE_MISMATCH`);
 * - the sender's evidence is capped to `evidence` (anything else becomes `none`);
 * - `sender.declared` is dropped unless `declaresSender`.
 */
export interface EmitSource {
  /** Channel id: the adapter's id (a bridge's pinned hello id). */
  channel: string;
  /** The configured account. */
  account: string;
  /** Evidence this channel may give (deployment grant ∩ caps); `none` is always allowed. */
  evidence: readonly Evidence[];
  /** `caps.declaresSender`: whether it may attach a declared identity to inbound messages. */
  declaresSender: boolean;
  /**
   * `caps.agentSenders`: every sender is another party's agent, authenticated by the channel.
   * Applied after `Policy.identify` (which cannot undo it): kind `agent`, principal its `declared`
   * with label `agent` when that is in the channel's namespace (`<channel>:<id>`; null otherwise or
   * without one), `trustedAgent`, never `self` (ID-7). Default false.
   */
  agentSenders?: boolean;
}

/**
 * Stable prefix of `IngressResult.error` for an envelope that claims another channel,
 * account or reply route than the source that emitted it (refused, `action: "invalid"`).
 */
export const SOURCE_MISMATCH = 'source_mismatch:';

/** PB-8: the backends with a deliver in flight into an envelope's conversation (`IngressOptions.echoPending`). */
type EchoPending = readonly { backend: string; settled: Promise<void> }[];

export interface IngressResult {
  /** The host durably took the envelope (also true for a deliberate drop). */
  accepted: boolean;
  /** The strongest table delivery: `dispatch`, else `observe` (context / digest), else `host` (only queued), else `drop`. */
  action: 'dispatch' | 'observe' | 'host' | 'drop' | 'resolve' | 'interrupt' | 'command' | 'duplicate' | 'invalid';
  inputId?: string;
  sessionKey?: string;
  origin?: Origin;
  result?: CommandResult;
  error?: string;
  /** Deliveries through watches (only when a watch rule won a session). */
  watched?: WatchDelivery[];
  /** Every target session, table rules and watches. */
  deliveries?: DeliveryOutcome[];
  /** Queued for the host: the first of `hosts`. */
  host?: { cursor: number; duplicate: boolean; bindingId: string };
  /** Every queue entry made (one per backend a matching rule names, one for the untargeted queue); absent when none. */
  hosts?: { cursor: number; duplicate: boolean; bindingId: string; to?: string }[];
  /** Queue entries set aside, not appended yet (PB-8, `IngressOptions.echoPending`): the rule and the backend; absent when none. */
  deferred?: { bindingId: string; to: string }[];
  /** Why (also persisted: `Router.explain(inputId)`). */
  explanation?: Explanation;
  /** A command (topic or embedder) was answered instead of delivering the input. */
  command?: { name: string; ok: boolean; reply: string; topic?: string };
  /**
   * The envelope as processed: with an `EmitSource`, evidence capped and `declared`
   * dropped. What the input, the host queue and records hold. The caller's object
   * is never changed; when nothing was capped this is that object.
   */
  envelope?: InboundEnvelope;
  /** The source capped the sender's evidence: what the envelope claimed. */
  claimedEvidence?: Evidence;
}

/**
 * Turns adapter claims into stamped, routed inputs. Identity is only ever
 * concluded by `Policy.identify`; whatever the envelope says about the sender is
 * evidence. Where the input goes is the `Router`'s binding tables.
 */
export class Ingress {
  private readonly policy: FullPolicy;
  private readonly router: Router;
  private readonly inputIdOf: (env: InboundEnvelope) => string;
  private seen = new Map<string, IngressResult>();
  /** Envelopes being processed, so a concurrent duplicate waits for (and reuses) the first. */
  private inflight = new Map<string, Promise<IngressResult>>();
  /** `${channel}:${account}:${envelopeId}` → inputId, so revisions keep the original input id. */
  private inputIds = new Map<string, string>();

  constructor(private readonly o: IngressOptions) {
    this.policy = withDefaults(o.policy);
    const newId = o.newId;
    this.inputIdOf = newId ? () => newId('in') : (env) => envelopeInputId(env.channel, env.account, env.id);
    this.router =
      o.router ??
      new Router({
        agents: [{ name: DEFAULT_AGENT, sessionPrefix: '' }],
        defaultAgent: DEFAULT_AGENT,
        ...(this.policy.admit ? { legacyAdmit: this.policy.admit } : { config: { version: 'default', bindings: defaultBindings({ agent: DEFAULT_AGENT }), identities: [] } }),
        ...(o.watches ? { watches: o.watches } : {}),
      });
  }

  /** A `ChannelContext.emit` implementation for one adapter, bound to `source` when given (see {@link EmitSource}). */
  emitter(source?: EmitSource): (env: InboundEnvelope) => Promise<EmitResult> {
    return async (env) => {
      const r = await this.accept(env, source);
      // accept refuses only invalid envelopes: never taken, so `permanent` (IN-7).
      return r.accepted
        ? {
            accepted: true,
            ...(r.inputId !== undefined ? { inputId: r.inputId } : {}),
            ...(r.action === 'resolve' && r.result
              ? {
                  actionResult: {
                    ok: r.result.ok,
                    ...(!r.result.ok && r.result.reason ? { reason: r.result.reason } : {}),
                    ...(!r.result.ok && r.result.message ? { message: r.result.message } : {}),
                  },
                }
              : {}),
          }
        : { accepted: false, permanent: true, ...(r.error !== undefined ? { error: r.error } : {}) };
    };
  }

  /**
   * Stamp and route one envelope. With `source` it is bound to the channel instance
   * that emitted it ({@link EmitSource}); without one the caller is trusted as is
   * (an embedder feeding envelopes it built itself, tests).
   */
  async accept(env: InboundEnvelope, source?: EmitSource): Promise<IngressResult> {
    const candidate = normalizeEnvelopeSource(env);
    const errs = errors(InboundEnvelope, candidate);
    if (errs.length) return { accepted: false, action: 'invalid', error: errs.slice(0, 3).join('; ') };
    // Before dedup: a forged envelope must not get a real message's input id back as a duplicate.
    const bad = source && sourceMismatch(candidate, source);
    if (bad) return { accepted: false, action: 'invalid', error: `${SOURCE_MISMATCH} ${bad}` };
    const norm = source ? capEnvelope(candidate, source) : candidate;
    const capped = norm.sender.evidence !== candidate.sender.evidence ? { claimedEvidence: candidate.sender.evidence } : {};
    // Per account too: a platform message id is shared by every bot account that receives it.
    const key = envKey(norm.channel, norm.account, norm.id);
    const prior = this.seen.get(key);
    if (prior) return { ...prior, action: 'duplicate', envelope: norm, ...capped };
    const running = this.inflight.get(key);
    if (running) {
      const first = await running.catch(() => undefined);
      return first?.accepted ? { ...first, action: 'duplicate', envelope: norm, ...capped } : this.accept(env, source);
    }
    const p = this.process(norm, capped.claimedEvidence, source).then((r) => ({ ...r, envelope: norm, ...capped }));
    this.inflight.set(key, p);
    try {
      const r = await p;
      if (r.accepted) this.remember(key, r);
      return r;
    } finally {
      this.inflight.delete(key);
    }
  }

  private remember(key: string, r: IngressResult): void {
    this.seen.set(key, r);
    const max = this.o.dedupWindow ?? 10_000;
    for (const k of this.seen.keys()) {
      if (this.seen.size <= max) break;
      this.seen.delete(k);
      this.inputIds.delete(k);
    }
  }

  /**
   * Who sent `env`, as the gateway concludes it: `Policy.identify`, then the outbound index
   * (this deployment's own message back is `self`, from the agent whose turn sent it), then the
   * backends' deliveries (a backend's own message back is `self` and nobody's, PB-8: `echoOf`).
   */
  private async stamp(env: InboundEnvelope, source?: Pick<EmitSource, 'agentSenders'>): Promise<{ origin: Origin; cause?: InputCause; sent?: ProducingTurn; echoOf?: string[]; pending?: EchoPending }> {
    const identified = await this.policy.identify({
      channel: env.channel,
      account: env.account,
      channelUserId: env.sender.channelUserId,
      evidence: env.sender.evidence,
      ...(env.sender.isBot !== undefined ? { isBot: env.sender.isBot } : {}),
      ...(env.sender.declared !== undefined ? { declared: env.sender.declared } : {}),
    });
    // ID-7: on a channel whose senders are all other parties' agents (`agentSenders`), the channel's
    // authentication decides, after `identify`: no identity entry and no embedder Policy makes one a
    // person, a member or the owner, and none is our own (its ids are never this deployment's sends).
    // Its declared id is a principal only in the channel's own namespace (`<channel>:<id>`): a bridge
    // declaring a member's or the owner's id (`fake:alice`) gets no principal, as a trusted agent
    // account's declaration naming a member does (`IdentityMap.identify`).
    const agentOnly = source?.agentSenders === true;
    const declared = env.sender.declared;
    const own = declared !== undefined && declared.length > env.channel.length + 1 && declared.startsWith(`${env.channel}:`);
    const identity: Awaited<ReturnType<FullPolicy['identify']>> = agentOnly
      ? { kind: 'agent', principal: own ? { id: declared!, labels: ['agent'] } : null, ...(declared !== undefined ? { declared } : {}), trustedAgent: true }
      : identified;
    let origin: Origin = {
      kind: identity.kind,
      principal: identity.principal,
      evidence: env.sender.evidence,
      ...(identity.declared !== undefined ? { declared: identity.declared } : {}),
      ...(identity.self ? { self: true } : {}),
      via: env.replyRoute ? routeKey(env.replyRoute) : conversationRouteKey(env),
      adapter: env.channel,
    };
    // Our own message back through a channel: found in the outbound index, never by what the envelope says.
    const authentic = RECOVERABLE.includes(env.sender.evidence);
    const sent = authentic && !agentOnly ? this.o.recover?.(env.channel, env.id) : undefined;
    // PB-8: or a message a backend delivered (no turn made it, so it is not in that index). A click is never one:
    // it belongs to the sender of the clicked message (PB-1), whatever id its envelope carries.
    const echoable = !sent && !agentOnly && this.o.deliveredBy !== undefined && mayBeEcho(env);
    const echoOf = echoable ? this.deliverers(env) : [];
    // Not on record: it may still be the message of a deliver in flight. Asked in this same step, so a
    // delivery is always either on record above or in flight here.
    const pending = echoable && !echoOf.length ? (this.o.echoPending?.(env) ?? []) : [];
    let cause: InputCause | undefined;
    if (sent) {
      const { declared: _d, ...rest } = origin;
      origin = { ...rest, kind: 'agent', principal: this.router.agentPrincipal(sent.from.agent), self: true };
      cause = causeFrom(sent, 'recovered');
    } else if (echoOf.length) {
      // The account's own message, as `selfAccounts` would have it: nobody's principal (not the owner's
      // either, when the account is the owner's own), and no chain: no turn of ours produced it.
      const { declared: _d, ...rest } = origin;
      origin = { ...rest, kind: 'agent', principal: null, self: true };
      cause = { peer: `${env.channel}:${env.sender.channelUserId}`, basis: 'none' };
    } else if (origin.kind === 'agent') {
      // Another agent: the chain does not come along a channel, unless a trusted agent account declared its hop.
      const peer = `${env.channel}:${env.sender.channelUserId}`;
      const claim = identity.trustedAgent && authentic ? env.sender.cause : undefined;
      cause = claim ? { peer, basis: 'declared', hop: claim.hop, ...(claim.chain !== undefined ? { chain: claim.chain } : {}) } : { peer, basis: 'none' };
    }
    return { origin, ...(cause ? { cause } : {}), ...(sent ? { sent } : {}), ...(echoOf.length ? { echoOf } : {}), ...(pending.length ? { pending } : {}) };
  }

  /** PB-8: the backends that delivered the message `env` is, or the message it revises (an edit the channel reports). */
  private deliverers(env: Pick<InboundEnvelope, 'channel' | 'id' | 'revisionOf'>): string[] {
    const ids = env.revisionOf !== undefined && env.revisionOf !== env.id ? [env.id, env.revisionOf] : [env.id];
    return [...new Set(ids.flatMap((id) => this.o.deliveredBy?.(env.channel, id) ?? []))];
  }

  /**
   * PB-8: settle the queue entries set aside for a deliver that was in flight (`echoPending`): each
   * is dropped when the message is now on record as one its backend delivered (its own echo, late),
   * else appended to that backend's queue. `ids`: only those; default every entry set aside, which
   * is what a start does with the ones a previous process left (the delivers they waited for are
   * settled by then, delivered or unknown). The input's explanation says what became of each.
   * Returns how many were dropped and how many queued.
   */
  resolveDeferred(ids?: readonly number[]): { dropped: number; queued: number } {
    const out = { dropped: 0, queued: 0 };
    const queue = this.o.hostQueue;
    if (!queue) return out;
    restoreEach(
      queue.deferred(),
      (d) => {
        if (ids && !ids.includes(d.id)) return;
        const { to, envelope, input } = d.item;
        const own = this.deliverers(envelope).includes(to);
        if (own) queue.discard(d.id);
        else queue.release(d.id);
        out[own ? 'dropped' : 'queued']++;
        const e = this.router.explain(input.inputId);
        // Still this input's routing (a later revision under the same input id replaces it).
        if (e?.deferred?.backends.includes(to)) {
          const left = e.deferred.backends.filter((b) => b !== to);
          if (left.length) e.deferred = { backends: left };
          else delete e.deferred;
          if (own) {
            e.echoOf = { backends: [...new Set([...(e.echoOf?.backends ?? []), to])], late: true };
            for (const m of e.matched) {
              if (m.to === to && m.on === 'host' && !m.rejected) m.rejected = { code: 'own_echo', message: `the message is one backend ${JSON.stringify(to)} delivered itself, on record only after it was routed: its echo is not queued for it` };
            }
            // Rules skipped decided nothing: with no other match the input went nowhere.
            if (!e.dropped && e.matched.every((m) => m.rejected)) e.dropped = 'no_match';
          }
          this.router.record(e);
        }
        this.o.onEchoSettled?.({ inputId: input.inputId, channel: envelope.channel, messageId: envelope.id, to, outcome: own ? 'own_echo' : 'queued' });
      },
      {
        kind: 'deferred_inbound',
        keyOf: (d) => `deferred:${d.id}`,
        ...(this.o.log ? { log: this.o.log } : {}),
        ...(this.o.onRestoreFailure ? { onFailure: this.o.onRestoreFailure } : {}),
      },
    );
    return out;
  }

  private async process(env: InboundEnvelope, claimedEvidence?: Evidence, source?: EmitSource): Promise<IngressResult> {
    const { origin, cause, echoOf, pending } = await this.stamp(env, source);

    // A click on an approval or stop button acts on a request or turn: it goes to the session that
    // owns it (Hub index), which re-checks who may act (resolver eligibility, Policy.control, still
    // the running turn). Other action ids are inputs and route through the bindings (`actionPrefix`).
    // Except a click on a message a backend sent: it is that backend's, whatever its action id says (PB-1).
    // Whether it is a click is the Router's test (an `action` event in any block, not only a lone one): the
    // two must agree, or a click the Router filters would come without its owner and fall to the other rules.
    const clickOf = this.o.clickOwner && routedActionIdOf(env) !== undefined ? this.o.clickOwner(env) : undefined;
    const click = env.admission === 'drop' || origin.self || clickOf !== undefined ? undefined : actionClick(env);
    if (click) {
      const owner = click.kind === 'question' ? click.sessionKey
        : this.o.hub ? this.o.hub.locate(click.kind === 'interrupt' ? { turnId: click.turnId } : { requestId: click.requestId }) : conversationRouteKey(env);
      const action = click.kind === 'interrupt' ? ('interrupt' as const) : ('resolve' as const);
      // Unknown id: check expired-parked requests before answering unknown_request without creating a lane.
      if (owner === undefined) {
        if (click.kind !== 'interrupt' && click.kind !== 'question') {
          const expired = this.o.lookupExpiredRequest?.({ requestId: click.requestId });
          if (expired) {
            return {
              accepted: true,
              action,
              sessionKey: expired.sessionKey,
              origin,
              result: { ok: false, reason: 'request_expired', message: expired.resumeHint },
            };
          }
        }
        return { accepted: true, action, origin, result: { ok: false, reason: click.kind === 'interrupt' ? 'stale_turn' : 'unknown_request' } };
      }
      let lane: Lane;
      try {
        lane = await this.o.lanes(owner);
      } catch (e) {
        if (!(e instanceof LaneUnavailableError)) throw e;
        return { accepted: true, action, sessionKey: owner, origin, result: { ok: false, reason: e.code } };
      }
      let answer: Decision | undefined;
      if (click.kind === 'question') {
        const req = this.o.hub?.snapshot(owner).pendingRequests.find((r) => r.requestId === click.requestId && r.kind === 'question');
        if (!req) {
          const expired = this.o.lookupExpiredRequest?.({ sessionKey: owner, requestId: click.requestId });
          if (expired) {
            return {
              accepted: true,
              action,
              sessionKey: owner,
              origin,
              result: { ok: false, reason: 'request_expired', message: expired.resumeHint },
            };
          }
          return { accepted: true, action, sessionKey: owner, origin, result: { ok: false, reason: 'already_resolved_or_unknown_request' } };
        }
        const event = env.content[0];
        const form = event?.type === 'event' && event.name === 'action' ? event.data.formValue : undefined;
        const parsed = questionFormAnswer(req, form && typeof form === 'object' && !Array.isArray(form) ? form as Record<string, unknown> : {});
        if (typeof parsed === 'string') return { accepted: true, action, sessionKey: owner, origin, result: { ok: false, reason: `bad_answer: ${parsed}` } };
        answer = parsed;
      }
      const cmd: Command =
        click.kind === 'interrupt'
          ? { type: 'interrupt', sessionKey: owner, turnId: click.turnId, origin }
          : { type: 'resolve', sessionKey: owner, requestId: click.requestId, decision: click.kind === 'question' ? answer! : { kind: click.kind }, origin };
      const result = await lane.command(cmd);
      return { accepted: true, action, sessionKey: owner, origin, result };
    }
    const embedderAction = env.admission === 'drop' || origin.self || !this.o.onAction || clickOf !== undefined ? undefined : actionIdOf(env);
    if (embedderAction !== undefined) {
      const handled = await this.o.onAction!({ actionId: embedderAction, env, origin });
      if (handled) return handled;
    }
    if (env.admission !== 'drop' && !origin.self && clickOf === undefined && routedActionIdOf(env) === undefined && this.o.onTextReply) {
      const handled = await this.o.onTextReply({ env, origin });
      if (handled !== undefined) return handled;
    }

    // The original's id: remembered, else (default ids) derived from it, so a revision still finds it after the window or a restart.
    const revisionOf =
      env.revisionOf !== undefined
        ? (this.inputIds.get(envKey(env.channel, env.account, env.revisionOf)) ?? (this.o.newId ? undefined : envelopeInputId(env.channel, env.account, env.revisionOf)))
        : undefined;
    const stampedSource = stampSource(env, cause);
    let input: InputRecord = {
      inputId: revisionOf ?? this.inputIdOf(env),
      origin,
      content: env.content,
      replyRoute: env.replyRoute,
      channelRef: channelRefOf(env),
      ...(cause ? { cause } : {}),
      source: stampedSource,
      channelContext: channelContext(env, this.replyOf(env)),
    };
    // PB-8: the echo of a backend's own deliver is no rule's that names that backend.
    const decision = await this.router.route(env, origin, input, { ...(clickOf !== undefined ? { clickOf } : {}), ...(echoOf ? { echoOf } : {}) });
    const own = decision.deliveries.filter((d) => d.source !== 'watch');
    // Latest-wins revisions keep the original input id, but only for context-only inputs:
    // a dispatched input may already be running, so its revision is a new input.
    if (revisionOf && own.some((d) => d.on === 'dispatch')) input = { ...input, inputId: this.inputIdOf(env) };
    this.inputIds.set(envKey(env.channel, env.account, env.id), input.inputId);
    const explanation: Explanation = { ...decision.explanation, inputId: input.inputId, ...(claimedEvidence !== undefined ? { claimedEvidence } : {}), ...(cause ? { cause } : {}), source: stampedSource };
    // PB-8: a backend that is sending into this conversation right now does not get the input until its
    // delivery has settled and says whether this is that message handed back (never for a click: `mayBeEcho`).
    const waitFor = (to: string | undefined) => (to !== undefined && this.o.hostQueue ? pending?.find((p) => p.backend === to) : undefined);
    const held = decision.hosts.flatMap((h) => (waitFor(h.to) ? [h.to!] : []));
    if (held.length) explanation.deferred = { backends: held };
    this.router.record(explanation);

    // The strongest table delivery is the input's own place (where a click on a choice is rewritten to).
    const primary = own.find((d) => d.on === 'dispatch') ?? own.find((d) => d.on === 'digest') ?? own[0];
    const slash = primary?.on === 'dispatch' && this.o.onCommand ? slashCommand(env.content) : undefined;
    if (slash && primary) {
      const handled = await this.o.onCommand!({ ...slash, env, origin, input, delivery: primary });
      if (handled) return { accepted: true, action: 'command', sessionKey: primary.sessionKey, inputId: input.inputId, origin, command: { name: slash.name, ...handled }, explanation };
    }
    // `/new`, `/topics`, `/switch` addressed to a topic session act on its conversation's topics; nothing is delivered.
    const cmd = primary?.on === 'dispatch' && primary.topic && this.router.topics ? parseTopicCommand(env.content) : undefined;
    if (cmd && primary) return this.topicCommand(cmd, primary, env, origin, input, explanation);
    if (primary && this.o.rewrite) {
      const rw = await this.o.rewrite({ env, origin, sessionKey: primary.sessionKey });
      if (rw?.content) {
        env = { ...env, content: rw.content };
        input = { ...input, content: rw.content };
      }
      if (rw?.sessionKey && rw.sessionKey !== primary.sessionKey) {
        // Another table delivery already going there yields to the rewritten primary.
        const i = decision.deliveries.findIndex((d) => d !== primary && d.sessionKey === rw.sessionKey && d.source !== 'watch');
        if (i >= 0) decision.deliveries.splice(i, 1);
        primary.sessionKey = rw.sessionKey;
        // Labelled with the topic whose session answers it (e.g. a parked one that asked the question), or none.
        const t = this.router.topics?.bySession(rw.sessionKey);
        if (t) primary.topic = { id: t.id, conversation: t.conversation, ...(t.title !== undefined ? { title: t.title } : {}) };
        else delete primary.topic;
      }
    }

    const outcomes: DeliveryOutcome[] = [];
    const watched: WatchDelivery[] = [];
    for (const d of decision.deliveries) {
      if (d.source === 'watch') continue;
      outcomes.push(await this.deliverOwn(d, env, origin, input));
    }
    // One queue entry per backend a matching rule names, and one for the untargeted queue.
    const hosts: NonNullable<IngressResult['hosts']> = [];
    const deferred: NonNullable<IngressResult['deferred']> = [];
    for (const h of decision.hosts) {
      if (this.o.hostQueue) {
        const { raw: _raw, ...envelope } = env;
        const item = { channelRef: channelRefOf(env), account: env.account, bindingId: h.bindingId, ...(h.to !== undefined ? { to: h.to } : {}), ...(h.tag !== undefined ? { tag: h.tag } : {}), input, envelope, receivedAt: Date.now() };
        const wait = waitFor(h.to);
        if (wait) {
          // Set aside, durably: appended or dropped once the delivery it may be the echo of has settled.
          const id = this.o.hostQueue.defer({ ...item, to: h.to! });
          deferred.push({ bindingId: h.bindingId, to: h.to! });
          void wait.settled.then(() => this.resolveDeferred([id])).catch((err: unknown) => this.o.onEchoError?.(err));
          continue;
        }
        // PB-2: a click on a backend's own message is its input, but does not grant it the conversation
        // (sending the message took one; the admin taking it away is not undone by a click on an old card).
        const r = this.o.hostQueue.append(item, clickOf !== undefined ? { grantConversation: false } : {});
        hosts.push({ ...r, bindingId: h.bindingId, ...(h.to !== undefined ? { to: h.to } : {}) });
      } else this.o.onHostUnavailable?.({ inputId: input.inputId, bindingId: h.bindingId });
    }
    let host: IngressResult['host'];
    if (hosts[0]) {
      const { to: _to, ...first } = hosts[0];
      host = first;
    }
    for (const d of decision.deliveries) {
      if (d.source !== 'watch' || !this.o.watches || d.watchId === undefined) continue;
      try {
        // No reply summary: it would describe the watched source, not where the reply goes.
        const w = await this.o.watches.deliverWatch(d.watchId, env, origin, channelContext(env, undefined), cause, input.source);
        watched.push(w);
        const u = w.unavailable;
        // The target session refused it (FC-3): recorded and explained like a table delivery.
        if (u) await Promise.resolve(this.o.onUnavailable?.({ sessionKey: d.sessionKey, on: u.on, code: u.code, message: u.message, input: u.input })).catch((err: unknown) => this.o.onReplyError?.(err));
        outcomes.push({ bindingId: d.bindingId, source: d.source, on: d.on, sessionKey: d.sessionKey, ...(w.inputId ? { inputId: w.inputId } : {}), ...(w.result ? { result: w.result } : {}), ...(u ? { result: { ok: false, reason: u.code } as CommandResult, unavailable: { code: u.code, message: u.message } } : {}), watch: w });
      } catch (e) {
        this.o.onWatchError?.(e);
      }
    }

    // Refused deliveries say so in `explain` (recorded again, same input id).
    const refused = outcomes.filter((x) => x.unavailable);
    if (refused.length) {
      for (const m of explanation.matched) {
        const r = refused.find((x) => x.bindingId === m.bindingId && x.source === m.source);
        if (r) m.rejected = { code: r.unavailable!.code, message: r.unavailable!.message };
      }
      this.router.record(explanation);
    }

    if (this.o.onUndispatched && !hosts.length && !deferred.length && clickOf === undefined && !outcomes.some((x) => x.on === 'dispatch')) {
      try {
        await this.o.onUndispatched({ env, origin, input });
      } catch (err) {
        this.o.onReplyError?.(err);
      }
    }

    const first = outcomes.find((x) => x.source !== 'watch' && x.on === 'dispatch') ?? outcomes.find((x) => x.source !== 'watch');
    const action: IngressResult['action'] = first ? (first.on === 'dispatch' ? 'dispatch' : 'observe') : host || deferred.length ? 'host' : 'drop';
    return {
      accepted: true,
      action,
      inputId: first?.inputId ?? input.inputId,
      ...(first ? { sessionKey: first.sessionKey } : {}),
      origin,
      ...(first?.result ? { result: first.result } : {}),
      ...(watched.length ? { watched } : {}),
      deliveries: outcomes,
      ...(host ? { host } : {}),
      ...(hosts.length ? { hosts } : {}),
      ...(deferred.length ? { deferred } : {}),
      explanation,
    };
  }

  /**
   * Deliver a queued host-inbound item to a session the host names (`inbound.redispatch`),
   * as the input it was when it arrived: same origin (sender, evidence, route), content,
   * reply route and channel context, plus `channelContext.redispatchedBy`; as a turn's input, or
   * (`on: "context"`, a module's `KernelContext.redispatch`) as context (IN-6). Its input id is
   * `<original>~r<cursor>`. Both explanations are recorded: the new input's
   * (`redispatchOf`), and the original's gains a `redispatched` entry. Idempotency
   * per cursor is the caller's (the queue records it, pending from `beforeDeliver`).
   * The delivery goes straight to the session: a topic command in the item's text
   * (`/new`, `/topics`, `/switch`) is plain input here, not handled as a command.
   */
  async redispatch(
    item: InboundItem,
    o: {
      agent?: string;
      session?: SessionScope;
      launch?: SessionLaunch;
      /** U21: `false` = this dispatch hands no channel history. */
      history?: boolean;
      /** Default `dispatch`; `context` records it as context of the session (IN-6), never a turn's input. */
      on?: 'dispatch' | 'context';
      by: string;
      /** Why, recorded on the new input's `redispatchOf.note` (`aio explain`). */
      note?: string;
      /** Called with the placed delivery before it is made: a refusal stops it (nothing delivered or recorded). */
      beforeDeliver?: (d: RouteDelivery, inputId: string, launch?: { cwd?: string; envKeys: string[]; outcome: string }) => { ok: true } | { ok: false; code: string; message: string };
    },
  ): Promise<{ ok: true; delivery: RouteDelivery; outcome: DeliveryOutcome; inputId: string; launch?: { cwd?: string; envKeys: string[]; outcome: string } } | { ok: false; code: string; message: string }> {
    const env = item.envelope;
    const origin = item.input.origin;
    const inputId = `${item.input.inputId}~r${item.cursor}`;
    let r: ReturnType<Router['redirect']>;
    try {
      r = this.router.redirect(env, origin, {
        inputId,
        ...(o.agent !== undefined ? { agent: o.agent } : {}),
        ...(o.session !== undefined ? { session: o.session } : {}),
        ...(o.launch !== undefined ? { launch: o.launch } : {}),
        ...(o.on !== undefined ? { on: o.on } : {}),
        redispatchOf: { inputId: item.input.inputId, cursor: item.cursor, by: o.by, ...(o.note !== undefined ? { note: o.note } : {}) },
      });
    } catch (e) {
      if (e instanceof RouterError) return { ok: false, code: e.code === 'invalid' ? 'invalid_frame' : e.code, message: e.message };
      throw e;
    }
    if (!r.ok) return r;
    const { explanation } = r;
    if (item.input.source) explanation.source = item.input.source;
    const delivery: RouteDelivery = o.history === false ? { ...r.delivery, noHistory: true } : r.delivery;
    const before = o.beforeDeliver?.(delivery, inputId, explanation.matched[0]!.launch);
    if (before && !before.ok) return before;
    const input: InputRecord = { ...item.input, inputId, channelContext: { ...item.input.channelContext, redispatchedBy: o.by } };
    const outcome = await this.deliverOwn(delivery, env, origin, input);
    if (outcome.unavailable) explanation.matched[0]!.rejected = { code: outcome.unavailable.code, message: outcome.unavailable.message };
    this.router.record(explanation);
    if (outcome.result?.ok !== false) {
      const orig = this.router.explain(item.input.inputId);
      if (orig) {
        const entry = { cursor: item.cursor, inputId, sessionKey: delivery.sessionKey, ...(delivery.agent ? { agent: delivery.agent } : {}), by: o.by, at: explanation.at };
        this.router.record({ ...orig, redispatched: [...(orig.redispatched ?? []), entry] });
      }
    }
    const launch = explanation.matched[0]!.launch;
    return { ok: true, delivery, outcome, inputId, ...(launch ? { launch } : {}) };
  }

  /** One table delivery: a turn, a context record, or a digest item. */
  private async deliverOwn(d: RouteDelivery, env: InboundEnvelope, origin: Origin, input: InputRecord): Promise<DeliveryOutcome> {
    const base = { bindingId: d.bindingId, source: d.source, on: d.on, sessionKey: d.sessionKey, ...(d.agent ? { agent: d.agent } : {}), inputId: input.inputId };
    if (d.sessionKey.startsWith('role:')) {
      // A role nobody holds now: held for it (SI-12), never a session of that name.
      const role = d.sessionKey.slice('role:'.length);
      const h = this.o.holdForRole
        ? await this.o.holdForRole({ role, on: d.on, env, origin, input })
        : { ok: false as const, code: 'no_role_holder', message: `no live session holds the role ${JSON.stringify(role)}` };
      if (h.ok) return { ...base, result: { ok: true, disposition: 'queued' } };
      return { ...base, result: { ok: false, reason: h.code, message: h.message }, unavailable: { code: h.code, message: h.message } };
    }
    if (d.on === 'digest' && this.o.watches && d.digest) {
      const w = await this.o.watches.deliverDigest(
        { rule: `${d.source}:${d.bindingId}`, sessionKey: d.sessionKey, digest: d.digest, source: sourceOf(d.match), ...(d.note !== undefined ? { note: d.note } : {}) },
        env,
        origin,
        channelContext(env, undefined),
        input.cause,
        input.source,
      );
      return { ...base, ...(w.inputId ? { inputId: w.inputId } : {}), ...(w.result ? { result: w.result } : {}), watch: w };
    }
    let lane: Lane;
    try {
      lane = await this.o.lanes(d.sessionKey, d.agent, d.launch);
    } catch (e) {
      if (!(e instanceof LaneUnavailableError)) throw e;
      try {
        await this.o.onUnavailable?.({ sessionKey: d.sessionKey, ...(d.agent ? { agent: d.agent } : {}), on: d.on, code: e.code, message: e.message, input });
      } catch (err) {
        this.o.onReplyError?.(err);
      }
      return { ...base, result: { ok: false, reason: e.code }, unavailable: { code: e.code, message: e.message } };
    }
    // The model sees which topic it is in (and, in the current one, how to rotate or switch with the output tools).
    if (d.topic) {
      const current = this.router.topics?.get(d.topic.id)?.state !== 'parked';
      const hint = !current ? undefined : typeof this.o.topicHint === 'function' ? this.o.topicHint(d.agent) : this.o.topicHint;
      input = { ...input, channelContext: { ...input.channelContext, ...topicContext(d.topic, hint) } };
    }
    if (d.on === 'dispatch') {
      await this.handHistory(lane, d, env, input);
      // Manual reply mode: the turn runs and is recorded, but carries no reply route so the
      // compositor does not auto-send its final answer; the agent sends explicitly via `aio send`.
      const turnInput = d.reply === 'manual' ? { ...input, replyRoute: null } : input;
      const result = await lane.command({ type: 'input', sessionKey: d.sessionKey, input: turnInput, mode: d.mode ?? env.modeHint ?? 'queue' });
      return { ...base, result };
    }
    // context (or a digest without the watch machinery: recorded, never batched)
    const result = await lane.observe(input);
    return { ...base, result };
  }

  /**
   * What the conversation said before a dispatched channel message (CHANNELS §1c), recorded
   * as context in the session it goes to: the thread it is in, or the recent chat when that
   * session has dispatched nothing yet. Not for a later topic of the conversation (`/new`,
   * a rotation: a deliberate fresh start). Never fails the delivery.
   */
  private async handHistory(lane: Lane, d: RouteDelivery, env: InboundEnvelope, input: InputRecord): Promise<void> {
    const fetch = this.o.history;
    const sessionKey = d.sessionKey;
    // U21: the host said this dispatch goes without history (it has its own recap, or the same messages under other ids).
    if (!fetch || !env.replyRoute || d.noHistory) return;
    const scope: HistoryScope | undefined =
      env.conversation.kind === 'thread' && env.conversation.threadId ? 'thread' : env.conversation.kind === 'group' ? 'chat' : undefined;
    if (!scope || (scope === 'chat' && lane.dispatched())) return;
    if (d.topic && (this.router.topics?.list({ conversation: d.topic.conversation }).length ?? 0) > 1) return;
    try {
      const records: InputRecord[] = [];
      for (const h of await fetch(env, scope)) {
        const r = await this.historyRecord(h, env, sessionKey);
        if (r) records.push(r);
      }
      if (records.length) await lane.history(records, scope);
    } catch (err) {
      this.o.onHistoryError?.(err, { sessionKey, scope, inputId: input.inputId });
    }
  }

  /** One earlier message as a context input of `sessionKey`, stamped like an inbound one; undefined to leave it out. */
  private async historyRecord(h: InboundEnvelope, env: InboundEnvelope, sessionKey: string): Promise<InputRecord | undefined> {
    if (!h || errors(InboundEnvelope, h).length) return undefined;
    // Only the same channel instance's own earlier messages, never the trigger itself or anything after it.
    if (h.id === env.id || h.channel !== env.channel || h.account !== env.account) return undefined;
    if (h.replyRoute && (h.replyRoute.channel !== env.channel || h.replyRoute.account !== env.account)) return undefined;
    if (env.sentAt !== undefined && h.sentAt !== undefined && h.sentAt > env.sentAt) return undefined;
    // At most what the trigger could claim, and no out-of-band sender claims (declared, hop).
    const { declared: _d, cause: _c, ...sender } = h.sender;
    const item: InboundEnvelope = { ...h, sender: { ...sender, evidence: sender.evidence === env.sender.evidence ? sender.evidence : 'none' }, admission: 'observe' };
    const { origin, cause, sent } = await this.stamp(item);
    // Written by the receiving session itself: its harness has it already.
    if (sent?.from.sessionKey === sessionKey) return undefined;
    return {
      // The id the message has when it arrives as an event, so either copy is the other's duplicate.
      inputId: this.inputIds.get(envKey(item.channel, item.account, item.id)) ?? this.inputIdOf(item),
      origin,
      content: item.content,
      replyRoute: item.replyRoute,
      ...(cause ? { cause } : {}),
      source: stampSource(item, cause),
      channelContext: channelContext(item, undefined),
    };
  }

  /** Answer a topic command, checked by `Policy.control` (as a `reset` of the session it was sent to). */
  private async topicCommand(cmd: TopicCommand, d: RouteDelivery, env: InboundEnvelope, origin: Origin, input: InputRecord, explanation: Explanation): Promise<IngressResult> {
    const topics = this.router.topics!;
    const conversation = d.topic!.conversation;
    const agent = d.agent ?? DEFAULT_AGENT;
    let ok = (await this.policy.control({ sessionKey: d.sessionKey, op: 'reset', origin })) === 'allow';
    let reply: string;
    let now: TopicRecord | undefined = topics.get(d.topic!.id);
    if (!ok) reply = 'Topic commands are only for the owner.';
    else if (cmd.name === 'new') {
      // `/new --on box-a --cwd ~/src/app --model fast [title]`: placed where the flags say, checked before the topic is made.
      const parsed = parseNewFlags(cmd.arg);
      let placed: { apply(sessionKey: string): string } | undefined;
      let refused: string | undefined;
      let listed = false;
      if ('error' in parsed) refused = parsed.error;
      else if (Object.keys(parsed.flags).length) {
        if (!this.o.placeTopic) refused = 'This daemon does not place sessions (/new takes a title only here).';
        else {
          // The topic's title (a herdr tab's label when it runs in one).
          const r = await this.o.placeTopic({ agent, origin, flags: parsed.flags, ...(parsed.title ? { title: parsed.title } : {}) });
          if ('reply' in r) {
            refused = r.reply;
            listed = r.listed === true;
          } else placed = r;
        }
      }
      if (refused !== undefined) {
        // `/new --on` alone: the machines, nothing made.
        ok = listed;
        reply = refused;
      } else {
        const title = 'error' in parsed ? undefined : parsed.title;
        const r = this.router.newTopic(agent, conversation, title ? { title } : {}, 'user');
        now = r.topic;
        const where = placed ? ` ${applyPlaced(placed, r.topic.sessionKey)}.` : '';
        reply = `New topic${r.topic.title ? `: ${r.topic.title}` : ''}.${where} Your next message starts it; /topics lists the earlier ones.`;
      }
    } else {
      const list = topics.list({ conversation, agent });
      if (cmd.name === 'topics') {
        const display = this.o.titleOf
          ? await Promise.all(list.map(async (t) => {
              const title = await this.o.titleOf!(t.sessionKey, conversation);
              return title !== undefined ? { ...t, title } : t;
            }))
          : list;
        reply = formatTopics(display);
      } else {
        const arg = cmd.arg ?? '';
        const n = /^#?\d+$/.test(arg) ? Number(arg.replace('#', '')) : undefined;
        const target = n !== undefined ? list[n - 1] : list.find((t) => t.id === arg);
        if (!target) {
          ok = false;
          reply = arg ? `No topic ${arg}. /topics lists them.` : 'Usage: /switch <number or id> (see /topics).';
        } else {
          const title = (this.o.titleOf ? await this.o.titleOf(target.sessionKey, conversation) : undefined) ?? target.title;
          if (target.state === 'current') reply = `Already in topic ${list.indexOf(target) + 1}${title ? `: ${title}` : ''}.`;
          else {
            now = topics.switchTo(target.id, 'user').topic;
            reply = `Switched to topic ${list.indexOf(target) + 1}${title ? `: ${title}` : ''}. It continues where it left off.`;
          }
        }
      }
    }
    if (env.replyRoute && this.o.systemReply) {
      try {
        await this.o.systemReply({ route: env.replyRoute, text: reply, operationId: `topic-cmd:${input.inputId}`, sessionKey: now?.sessionKey ?? d.sessionKey, inputId: input.inputId });
      } catch (e) {
        this.o.onReplyError?.(e);
      }
    }
    return {
      accepted: true,
      action: 'command',
      inputId: input.inputId,
      sessionKey: now?.sessionKey ?? d.sessionKey,
      origin,
      explanation,
      command: { name: cmd.name, ok, reply, ...(now ? { topic: now.id } : {}) },
    };
  }

  private replyOf(env: InboundEnvelope): string | undefined {
    if (!env.replyRoute || !this.o.replyCaps) return undefined;
    try {
      const c = this.o.replyCaps(env.replyRoute.channel, env.replyRoute.account);
      return c ? replySummary(c.caps, c.tier ?? c.caps.defaultTier) : undefined;
    } catch {
      return undefined;
    }
  }
}

/** Agent name of the router `Ingress` builds when given none. */
export const DEFAULT_AGENT = 'default';

/**
 * How a reply to this input will be shown, as one compact line (`channelContext.reply`):
 * `<tier> markdown=<none|basic|full> maxChars=<n> buttons=<yes|no> media=<kinds|none>`,
 * e.g. `card markdown=basic maxChars=4000 buttons=yes media=image,file,audio`.
 * `tier` is the rendering tier (`card` streams one editable message with process;
 * `final` sends only the final answer once the turn ends; `full`/`headline` likewise
 * by name); `media` lists the kinds the adapter can send. Key names are stable.
 */
export function replySummary(caps: ChannelCaps, tier: Tier): string {
  const media = caps.media.out.length ? caps.media.out.join(',') : 'none';
  return `${tier} markdown=${caps.text.markdown} maxChars=${caps.text.maxChars} buttons=${caps.buttons ? 'yes' : 'no'} media=${media}`;
}

/** `IngressOptions.topicHint` for agents that have the session_* output tools. */
export const TOPIC_TOOLS_HINT =
  'this conversation keeps topics: if this message starts a clearly unrelated subject, call session_rotate (title, summary) and end the turn; if it returns to an earlier topic, call session_list then session_switch and end the turn; otherwise just answer';

/** What an input routed to a topic carries: the topic's id and title, and the hint when given. */
export function topicContext(t: { id: string; title?: string }, hint?: string): InputRecord['channelContext'] {
  return { topic: t.id, ...(t.title !== undefined ? { topicTitle: t.title } : {}), ...(hint ? { topicTools: hint } : {}) };
}

/** A chat command on topics: `/new [title]`, `/topics`, `/switch <n|id>`. */
export interface TopicCommand {
  name: 'new' | 'topics' | 'switch';
  arg?: string;
}

/** The topic command a message is, if it is one (one text block, the command first). */
export function parseTopicCommand(content: ContentBlock[]): TopicCommand | undefined {
  if (content.length !== 1 || content[0]!.type !== 'text') return undefined;
  const m = /^\/(new|topics|switch)(?:\s+([\s\S]*))?$/i.exec(contentText(content, 2000).trim());
  if (!m) return undefined;
  const name = m[1]!.toLowerCase() as TopicCommand['name'];
  const arg = m[2]?.replace(/\s+/g, ' ').trim();
  if (name === 'topics' && arg) return undefined;
  return { name, ...(arg ? { arg } : {}) };
}

/**
 * Pin a new topic's session where `/new`'s flags said, once the topic is made: checked before, so
 * only a failed write is left; said in the reply (the topic runs where its agent runs), never thrown.
 */
export function applyPlaced(placed: { apply(sessionKey: string): string }, sessionKey: string): string {
  try {
    return placed.apply(sessionKey);
  } catch (e) {
    return `It was not placed (${(e as Error).message}): it runs where its agent runs; /new again places another`;
  }
}

/**
 * `/new`'s placement flags (feature `session.create.place`); `on: ""` is `--on` without a machine (list them).
 * `pane` (feature `session.pane`): `--pane` true, `--pane-required` `"required"`, `--headless` false.
 */
export interface NewTopicFlags {
  on?: string;
  cwd?: string;
  harness?: string;
  model?: string;
  effort?: string;
  pane?: boolean | 'required';
}

const NEW_FLAGS: Record<string, Exclude<keyof NewTopicFlags, 'pane'>> = { '--on': 'on', '--cwd': 'cwd', '--harness': 'harness', '--model': 'model', '--effort': 'effort' };
/** The flags without a value: where the new topic's agent runs its terminal UI (feature `session.pane`). */
const PANE_FLAGS: Record<string, boolean | 'required'> = { '--pane': true, '--pane-required': 'required', '--headless': false };
const NEW_USAGE = '/new [--on <machine>] [--cwd <dir>] [--harness <h>] [--model <name>] [--effort <e>] [--pane | --pane-required | --headless] [title]';

/**
 * `/new`'s argument: its flags first (`--on <machine>`, `--cwd <dir>`, `--harness <target>`,
 * `--model <name>`, `--effort <e>`, each once, and at most one of `--pane`, `--pane-required`,
 * `--headless`, in any order), then the title. `--on` alone (the last word, or before a flag
 * without a value) asks for the machines. An unknown `--flag` before the title is refused, so a
 * typo is never taken for a title.
 */
export function parseNewFlags(arg: string | undefined): { flags: NewTopicFlags; title?: string } | { error: string } {
  const words = (arg ?? '').split(' ').filter(Boolean);
  const flags: NewTopicFlags = {};
  let i = 0;
  for (; i < words.length && words[i]!.startsWith('--'); i++) {
    const pane = PANE_FLAGS[words[i]!];
    if (pane !== undefined) {
      if (flags.pane !== undefined) return { error: 'Give one of --pane, --pane-required, --headless.' };
      flags.pane = pane;
      continue;
    }
    const name = NEW_FLAGS[words[i]!];
    if (!name) return { error: `Unknown flag ${words[i]}. ${NEW_USAGE}` };
    if (flags[name] !== undefined) return { error: `${words[i]} is given twice.` };
    const value = words[i + 1];
    if (value === undefined || value.startsWith('--')) {
      if (name !== 'on') return { error: `${words[i]} needs a value.` };
      flags.on = '';
      continue;
    }
    flags[name] = value;
    i++;
  }
  const title = words.slice(i).join(' ');
  return { flags, ...(title ? { title } : {}) };
}

/** The `/topics` answer: newest first, numbered as `/switch <n>` takes them, the current one marked. */
export function formatTopics(list: TopicRecord[], now = Date.now()): string {
  if (!list.length) return 'No topics yet.';
  const lines = list.map((t, i) => `${t.state === 'current' ? '▶' : '  '} ${i + 1}. ${t.title ?? '(untitled)'} · ${ago(now - t.lastActiveAt)}`);
  return [`Topics (▶ current):`, ...lines, '/switch <n> resumes one, /new [title] starts another.'].join('\n');
}

function ago(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

const envKey = (channel: string, account: string, id: string) => `${channel}:${account}:${id}`;

/** The input id of a channel message: the same `(channel, account, envelope id)` is always the same input. */
export function envelopeInputId(channel: string, account: string, id: string): string {
  return `in_${createHash('sha256').update(`${channel}\u0000${account}\u0000${id}`).digest('hex').slice(0, 24)}`;
}

/** Why an envelope does not belong to the source that emitted it, if it does not. */
function sourceMismatch(env: InboundEnvelope, s: EmitSource): string | undefined {
  const at = `emitted by (${s.channel}, ${s.account})`;
  if (env.channel !== s.channel || env.account !== s.account) return `envelope claims (${env.channel}, ${env.account}), ${at}`;
  const r = env.replyRoute;
  if (r && (r.channel !== s.channel || r.account !== s.account)) return `reply route names (${r.channel}, ${r.account}), ${at}`;
  return undefined;
}

/** Normalize an envelope's `source` claim (snake_case → camelCase, unrecognized kinds → `'unknown'`) without mutating `env`. */
function normalizeEnvelopeSource(env: InboundEnvelope): InboundEnvelope {
  if (!env || typeof env !== 'object' || Array.isArray(env)) return env;
  const raw = (env as Record<string, unknown>).source;
  if (raw === undefined || typeof raw !== 'object' || raw === null || Array.isArray(raw)) return env;
  const parsed = parseInputSource(raw);
  if (JSON.stringify(raw) === JSON.stringify(parsed)) return env;
  return { ...env, source: parsed };
}

/**
 * Stamp `InputRecord.source` from the (evidence-capped) envelope and daemon-stamped cause.
 * - Unrecognized `source.kind` always becomes `'unknown'`.
 * - `'owner_device'` / `'owner_voice'` requires capped evidence `'platform_signed'`, else downgraded to `'unknown'`.
 * - Absent `source` infers `'webhook'` (`http-webhook`), `'extension_event'` (`provider`), or `'channel'`.
 * - Fills `channel` from verified `(env.channel, env.conversation.kind, chatName)` and `replyTo` from `replyRoute` when absent.
 * - When daemon-stamped `cause` is present, `chainId` and `hop` come strictly from `cause`.
 */
export function stampSource(env: InboundEnvelope, cause?: InputCause): InputSource {
  let out: InputSource;
  if (env.source !== undefined) {
    const parsed = parseInputSource(env.source);
    const kind =
      (parsed.kind === 'owner_device' || parsed.kind === 'owner_voice') && env.sender.evidence !== 'platform_signed'
        ? 'unknown'
        : parsed.kind;
    out = { ...parsed, kind };
  } else {
    const kind: InputSource['kind'] =
      env.channel === 'http-webhook' ? 'webhook' : env.channel === 'provider' ? 'extension_event' : 'channel';
    out = { kind };
  }
  if (!out.channel) {
    const chatName = typeof env.context?.chatName === 'string' && env.context.chatName.length > 0 ? env.context.chatName : undefined;
    out.channel = {
      id: env.channel,
      kind: env.conversation.kind,
      ...(chatName !== undefined ? { name: chatName } : {}),
    };
  }
  if (!out.replyTo && env.replyRoute) {
    out.replyTo = routeKey(env.replyRoute);
  }
  if (cause) {
    delete out.chainId;
    delete out.hop;
    if (cause.chain !== undefined) out.chainId = cause.chain;
    if (cause.hop !== undefined) out.hop = cause.hop;
  }
  return out;
}

/** The envelope with the sender capped to what the source may claim: a copy when anything changes, else `env` itself. */
function capEnvelope(env: InboundEnvelope, s: EmitSource): InboundEnvelope {
  const evidence = env.sender.evidence === 'none' || s.evidence.includes(env.sender.evidence) ? env.sender.evidence : 'none';
  // A declared hop is an out-of-band sender claim like `declared`: only from sources that may declare senders.
  const dropDeclared = (env.sender.declared !== undefined || env.sender.cause !== undefined) && !s.declaresSender;
  if (evidence === env.sender.evidence && !dropDeclared) return env;
  const { declared, cause, ...sender } = env.sender;
  return { ...env, sender: { ...sender, ...(declared !== undefined && !dropDeclared ? { declared } : {}), ...(cause !== undefined && !dropDeclared ? { cause } : {}), evidence } };
}

/** `/name args` as the whole text of a message (one text block), else undefined. */
export function slashCommand(content: ContentBlock[]): { name: string; args: string } | undefined {
  if (content.length !== 1 || content[0]!.type !== 'text') return undefined;
  const m = /^\/([a-z][a-z0-9_-]*)(?:\s+([\s\S]*))?$/i.exec(content[0]!.text.trim());
  return m ? { name: m[1]!.toLowerCase(), args: (m[2] ?? '').trim() } : undefined;
}

function actionIdOf(env: InboundEnvelope): string | undefined {
  if (env.content.length !== 1) return undefined;
  const c = env.content[0]!;
  return c.type === 'event' && c.name === 'action' && typeof c.data.actionId === 'string' ? c.data.actionId : undefined;
}

function actionClick(env: InboundEnvelope) {
  const id = actionIdOf(env);
  if (id === undefined) return undefined;
  const stop = parseInterruptActionId(id);
  if (stop) return { kind: 'interrupt' as const, turnId: stop.turnId };
  const question = parseQuestionActionId(id);
  if (question) return { kind: 'question' as const, ...question };
  return parseActionId(id);
}

function channelContext(env: InboundEnvelope, reply: string | undefined): InputRecord['channelContext'] {
  const ctx: InputRecord['channelContext'] = {
    // Adapter-supplied facts (mail subject, chat name…) first; the core fields below win on clashes.
    ...env.context,
    channel: env.channel,
    conversationKind: env.conversation.kind,
    conversationId: env.conversation.id,
  };
  // Set by the lane when the loop guard stops an input; an adapter can not claim it.
  delete ctx.loopGuard;
  // Set by the daemon only, for the owner's own harness command (passed to the harness as typed).
  delete ctx.nativeCommand;
  // The sender's id on the channel. Tools that address people on the platform (mention)
  // need it even when a host rewrote `origin.principal` into an id of its own, which is
  // what `resolve.onBehalfOf` does: the principal is then no longer `<channel>:<user id>`.
  if (env.sender.channelUserId) ctx.senderId = env.sender.channelUserId;
  if (env.sender.displayName !== undefined) ctx.senderName = env.sender.displayName;
  if (env.sender.isBot !== undefined) ctx.senderIsBot = env.sender.isBot;
  if (env.sentAt !== undefined) ctx.sentAt = env.sentAt;
  // The reply chain, for hosts (e.g. which earlier message a reply answers); the preface does not show it.
  if (env.rootMessageId !== undefined) ctx.rootMessageId = env.rootMessageId;
  if (env.parentMessageId !== undefined) ctx.parentMessageId = env.parentMessageId;
  if (reply !== undefined) ctx.reply = reply;
  return ctx;
}
