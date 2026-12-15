import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AckState,
  BlobStore,
  ChannelAdapter,
  ChannelCaps,
  ChannelContext,
  ChannelProfile,
  ConversationSpec,
  EmitResult,
  HistoryScope,
  InboundEnvelope,
  ProgressView,
  RenderedMessage,
  ReplyRoute,
  SendOp,
  SendResult,
} from '@agents-io/protocol';
import { routeKey } from '@agents-io/protocol';
import { CardKitCard, LarkApiError, errCode } from './cardkit.js';
import { resolveConfig, unknownChatProcess, type LarkBotConfig, type ProcessMode, type ResolvedConfig } from './config.js';
import { CotBubble, closeOpenBubble, type OpenBubble } from './cot.js';
import { InboundEnricher } from './enrich.js';
import { HistoryFetcher } from './history.js';
import { inlineMentions } from './mentions.js';
import { CHANNEL_ID, mapCardAction, mapMessageEvent, senderId } from './inbound.js';
import {
  EL,
  PANEL_ORDER,
  actionElement,
  actionElementId,
  buildModel,
  fitProcessCard,
  footerElement,
  labels,
  panelElement,
  processCard,
  splitMarkdown,
  statusElement,
  type PanelKey,
  type ProcessModel,
} from './process-card.js';
import {
  CHOICE_KEY,
  QUESTION_KEY,
  MENTIONS_KEY,
  choiceFormCard,
  questionFormCard,
  larkFileType,
  mentionMessage,
  neutral,
  type ChoiceData,
  type QuestionData,
  type MentionsData,
  cardMessage,
  fitCard,
  isLarkCard,
  needsCard,
  outcomeCard,
  splitText,
  textMessage,
  uuidFor,
  type OutMessage,
} from './render.js';
import { ReactionPlacer, mapReaction, type ReactionAction } from './reactions.js';
import { defaultLarkDeps } from './sdk.js';
import { DedupWindow, MemoryDeclaredSenderStore, type DeclaredSenderStore } from './store.js';
import type { LarkClientLike, LarkConnectionParams, LarkDeps, RawCardActionEvent, RawMessageEvent, RawReactionEvent } from './types.js';

export { LarkApiError };

export interface LarkBotOptions {
  /** Replace SDK construction (tests, custom HTTP agents). */
  deps?: LarkDeps;
  /** Where declared senders are recorded. Default: bounded in-memory. */
  store?: DeclaredSenderStore;
  /**
   * A directory of this adapter's own (0700): thinking bubbles still open are recorded there, so
   * a restarted process closes the ones the previous one left spinning. Default: none (they spin).
   */
  stateDir?: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Where degradations are reported before `start()` supplies the host's logger. */
  log?: ChannelContext['log'];
  /** Blob store outbound attachments are read from (default: `ChannelContext.blobs` from `start`). */
  blobs?: BlobStore;
  /** Live connection state callback (`ChannelInit.onState`, TS-2 / TS-6). */
  onState?: (s: { connected: boolean; error?: string }) => void;
}

type MsgKind = 'card' | 'text' | 'post' | 'cardkit';

/**
 * How a process card is updated, best first: `stream` = CardKit streaming mode with per-element
 * updates (typewriter answer), `update` = CardKit full card replacement, `patch` = an ordinary
 * interactive message replaced through `im.message.patch`.
 */
export type CardLevel = 'stream' | 'update' | 'patch';
const LEVEL_RANK: Record<CardLevel, number> = { stream: 0, update: 1, patch: 2 };

interface ProcState {
  route: ReplyRoute;
  level: CardLevel;
  card?: CardKitCard;
  cot?: CotBubble;
  /** `cot` never shows thinking/tools on the card; `auto` does once the bubble failed. */
  mode: 'cot' | 'auto' | 'panels';
  /** Streaming level: what each element last received. */
  sent: Map<string, string>;
  panels: Set<PanelKey>;
  actions: string[];
  lastAuxAt: number;
  /** Full-card levels: the card JSON last sent. */
  lastCard?: string;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const BOUND = 2000;
/** Emits retried by the adapter after the event was already acked. */
const EMIT_RETRIES = 5;
/** Lark codes for a missing scope / app permission: remembered for the whole app, not one chat. */
const PERMISSION_CODES = new Set([99991672, 99991679, 99991663]);

/**
 * How Lark reads a route's conversation id when the bot starts a message: a chat (`oc_…`), or a
 * person, for a DM the bot opens itself (the host sends to someone who has not written to the bot
 * yet): `ou_…` is their open_id, `on_…` their union_id. Lark creates the p2p chat on that first
 * message, and only for people in the app's visible range (others: an API error, not a message).
 */
export function receiveIdType(id: string): 'chat_id' | 'open_id' | 'union_id' {
  return id.startsWith('ou_') ? 'open_id' : id.startsWith('on_') ? 'union_id' : 'chat_id';
}

function bounded<K, V>(m: Map<K, V>, k: K, v: V): void {
  m.delete(k);
  m.set(k, v);
  if (m.size > BOUND) {
    const oldest = m.keys().next();
    if (!oldest.done) m.delete(oldest.value);
  }
}

const isPermissionError = (e: unknown) =>
  e instanceof LarkApiError && ((e.code !== undefined && PERMISSION_CODES.has(e.code)) || (e.code === undefined && /\b(403|404)\b/.test(e.message)));

/**
 * Channel adapter for the official Feishu/Lark bot platform: events arrive over the SDK's
 * WebSocket long connection (no public URL needed), messages go out through the REST API.
 * Messages that carry `progress` are rendered as a native process card (and, per `process`,
 * Feishu's thinking bubble); see `config.ts`.
 */
export class LarkBotAdapter implements ChannelAdapter {
  readonly id = CHANNEL_ID;
  private readonly cfg: ResolvedConfig;
  private readonly deps: LarkDeps;
  private readonly store: DeclaredSenderStore;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly dedup: DedupWindow;
  private clientInst: LarkClientLike | undefined;
  private botOpenId: string | undefined;
  private account = 'default';
  /** `start` ran: `account` is the one this bot receives as (outbound checks routes against it). */
  private started = false;
  private logFn: ChannelContext['log'] | undefined;

  private readonly sends = new Map<string, Promise<SendResult>>();
  private readonly kinds = new Map<string, MsgKind>();
  private readonly tails = new Map<string, Promise<void>>();
  private readonly lastPatchAt = new Map<string, number>();
  private readonly lastSeq = new Map<string, number>();
  private readonly procs = new Map<string, ProcState>();
  /** Process state opened before the reply card, keyed by route and turn. */
  private readonly previews = new Map<string, ProcState>();
  /**
   * operationId → the process state (bubble) and CardKit card of a send not yet confirmed. A retry
   * reuses them: Lark's uuid dedup returns the message first sent, which shows that card, and
   * the bubble is already open.
   */
  private readonly pendingProcs = new Map<string, { st: ProcState; card?: CardKitCard; level?: CardLevel; shown?: ProcessModel }>();
  /** `app` or `chat:<id>` → lowest card level that still works there, until a time. */
  private readonly cardFloor = new Map<string, { level: CardLevel; until: number }>();
  /** `app` or `chat:<id>` → thinking bubble off until a time. */
  private readonly cotOff = new Map<string, number>();
  private readonly cotTasks = new Set<Promise<void>>();
  private blobs: BlobStore | undefined;
  private readonly stateDir: string | undefined;
  private readonly onState: ((s: { connected: boolean; error?: string }) => void) | undefined;
  /** union_id / user_id → open_id, learned from inbound events (at tags need an open_id). */
  private readonly openIds = new Map<string, string>();
  /** open_id → union_id, learned from inbound events (history lists users by open_id; inbound ids are union_ids). */
  private readonly unionIds = new Map<string, string>();
  private readonly historyFetcher: HistoryFetcher;
  /** Message ids of the thinking bubbles this process opened (left out of history). */
  private readonly bubbleMessages = new Map<string, true>();
  /** blob ref → uploaded Lark key, so a retried send does not upload again. */
  private readonly uploads = new Map<string, { ref: string; mime: string }>();
  private readonly enricher: InboundEnricher;
  /** chat id → enrichment of its previous message, so messages reach the host in order. */
  private readonly inboundTails = new Map<string, Promise<void>>();
  /** chat id → its kind, learnt from inbound messages (`processByChat`, reactions). */
  private readonly chatKinds = new Map<string, 'dm' | 'group'>();
  /** DM chat id → the ids of the person in it, learnt from their messages (`processDmUsers`). */
  private readonly dmPeople = new Map<string, string[]>();
  private readonly reactionPlacer: ReactionPlacer;
  /** message id → the reaction on it being passed on, so reactions on one message reach the host in order. */
  private readonly reactionTails = new Map<string, Promise<void>>();
  /** Inbound message id → the reaction this bot put on it as an acknowledgement. */
  private readonly ackReactions = new Map<string, string>();
  /** Reactions failed for want of the permission: acknowledgements stay off until a restart. */
  private acksOff = false;

  constructor(config: LarkBotConfig, opts: LarkBotOptions = {}) {
    this.cfg = resolveConfig(config);
    this.deps = opts.deps ?? defaultLarkDeps;
    this.store = opts.store ?? new MemoryDeclaredSenderStore();
    this.sleep = opts.sleep ?? defaultSleep;
    this.now = opts.now ?? Date.now;
    this.dedup = new DedupWindow(this.cfg.dedupWindowMs, 10_000, this.now);
    this.botOpenId = this.cfg.botOpenId;
    this.logFn = opts.log;
    this.blobs = opts.blobs;
    this.stateDir = opts.stateDir;
    this.onState = opts.onState;
    this.enricher = new InboundEnricher({ client: () => this.client, store: this.store, cfg: this.cfg, now: this.now, log: (l, m) => this.log(l, m) });
    this.historyFetcher = new HistoryFetcher({
      client: () => this.client,
      cfg: this.cfg,
      account: () => this.account,
      botOpenId: () => this.botOpenId,
      enricher: this.enricher,
      unionOf: (openId) => this.unionIds.get(openId),
      isBubble: (messageId) => this.bubbleMessages.has(messageId),
      learn: (unionId, openId) => {
        bounded(this.openIds, unionId, openId);
        bounded(this.unionIds, openId, unionId);
      },
      now: this.now,
      log: (l, m) => this.log(l, m),
    });
    this.reactionPlacer = new ReactionPlacer({
      client: () => this.client,
      cfg: this.cfg,
      chatKind: (chatId) => this.chatKinds.get(chatId),
      learnChatKind: (chatId, kind) => bounded(this.chatKinds, chatId, kind),
      isBubble: (messageId) => this.bubbleMessages.has(messageId),
      log: (l, m) => this.log(l, m),
    });
  }

  caps(_account?: string): ChannelCaps {
    return {
      text: { maxChars: this.cfg.maxChars, markdown: 'basic' },
      edit: true,
      // Process cards stream the answer natively; the host may edit as often as this.
      ...(this.anyProcess() ? { nativeStream: { minIntervalMs: this.cfg.streamTextIntervalMs, maxBytes: this.cfg.maxCardKitBytes } } : {}),
      buttons: true,
      media: { in: ['image', 'file', 'audio'], out: ['image', 'file', 'audio'] },
      voiceOut: 'none',
      threads: true,
      approvals: 'buttons',
      defaultTier: 'card',
      evidence: ['platform_signed'],
      declaresSender: true,
      // Message sends carry a deterministic 50-char uuid (`uuidFor(account, operationId, part)`)
      // deduplicated by the platform for 1 hour; advertise 45 min for a 15 min safety margin.
      outboundDedup: { windowMs: 45 * 60_000 },
      // The thinking bubble shows progress first; the reply card opens at the first tool call (or once
      // the delay passed with something to show) and lists the steps, and carries no Stop control (the bubble has it).
      pacing: { openDelayMs: 5000, previewDelayMs: 2000, holdAnswerUntilOpen: true, openOnProcess: true, interruptButton: false },
    };
  }

  private params(): LarkConnectionParams {
    return {
      appId: this.cfg.appId,
      appSecret: this.cfg.appSecret,
      domain: this.cfg.domain,
      ...(this.cfg.encryptKey ? { encryptKey: this.cfg.encryptKey } : {}),
      ...(this.cfg.verificationToken ? { verificationToken: this.cfg.verificationToken } : {}),
    };
  }

  private get client(): LarkClientLike {
    return (this.clientInst ??= this.deps.createClient(this.params()));
  }

  private log(level: 'debug' | 'info' | 'warn', msg: string): void {
    this.logFn?.(level, msg);
  }

  // ---- inbound ----------------------------------------------------------------------------

  async start(ctx: ChannelContext): Promise<void> {
    this.account = ctx.account;
    this.started = true;
    this.logFn = ctx.log;
    this.blobs ??= ctx.blobs;
    if (!this.botOpenId) await this.discoverBot(ctx);
    void this.sweepOpenBubbles();

    const dispatcher = this.deps.createDispatcher(this.params());
    dispatcher.register({
      'im.message.receive_v1': (data: RawMessageEvent) => this.onMessage(ctx, data),
      'card.action.trigger': (data: RawCardActionEvent) => this.onCardAction(ctx, data),
      'im.message.reaction.created_v1': (data: RawReactionEvent) => this.onReaction(ctx, data, 'added'),
      'im.message.reaction.deleted_v1': (data: RawReactionEvent) => this.onReaction(ctx, data, 'removed'),
    });

    while (!ctx.signal.aborted) {
      const ws = this.deps.createWs(this.params());
      const aborted = new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
      try {
        await ws.start({ eventDispatcher: dispatcher });
        ctx.log('info', 'lark ws connected');
        this.onState?.({ connected: true });
        await aborted;
        ws.close();
        return;
      } catch (err) {
        try {
          ws.close({ force: true });
        } catch {
          /* already closed */
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (!ctx.signal.aborted) this.onState?.({ connected: false, error: msg });
        ctx.log('warn', `lark ws start failed, retrying: ${String(err)}`);
        await Promise.race([this.sleep(this.cfg.reconnectDelayMs), aborted]);
      }
    }
  }

  /** This app's bot as Lark has it now (`GET /open-apis/bot/v3/info`): its name, avatar and open_id. Throws on failure. */
  private async botInfo(): Promise<{ open_id?: string; app_name?: string; avatar_url?: string }> {
    const res = (await this.client.request({ method: 'GET', url: '/open-apis/bot/v3/info' })) as { code?: number; msg?: string; bot?: { open_id?: string; app_name?: string; avatar_url?: string } };
    if (res && typeof res.code === 'number' && res.code !== 0) throw new Error(`bot info: ${res.code} ${res.msg ?? ''}`.trim());
    return res?.bot ?? {};
  }

  /** Who this bot is on Lark (`ChannelAdapter.profile`): the app's name and avatar, and its open_id. */
  async profile(_account: string): Promise<ChannelProfile | undefined> {
    const bot = await this.botInfo();
    // The open_id is learnt here too when start could not (it gates @mention detection); a known one is never changed.
    if (!this.botOpenId && bot.open_id) this.botOpenId = bot.open_id;
    const out: ChannelProfile = {
      ...(bot.app_name?.trim() ? { displayName: bot.app_name.trim() } : {}),
      ...(bot.avatar_url ? { avatarUrl: bot.avatar_url } : {}),
      ...(bot.open_id ? { userId: bot.open_id } : {}),
    };
    return Object.keys(out).length ? out : undefined;
  }

  private async discoverBot(ctx: ChannelContext): Promise<void> {
    try {
      this.botOpenId = (await this.botInfo()).open_id;
      if (!this.botOpenId) ctx.log('warn', 'lark bot open_id not returned; @mention detection disabled (group messages are observe-only)');
    } catch (err) {
      ctx.log('warn', `lark bot discovery failed; set config.botOpenId to enable @mention detection: ${String(err)}`);
    }
  }

  /**
   * Wait for the host to take the message, but never past Lark's ack deadline. A failure
   * before the deadline rejects (the SDK answers 500, Lark redelivers, the dedup key is
   * dropped for it); once the deadline acked the event Lark will not redeliver, so the
   * adapter keeps the dedup key and retries the emit itself. An answer of `accepted: false`
   * (not `permanent`) counts as a failure too (IN-7: e.g. the daemon is stopping).
   */
  private async deliver(ctx: ChannelContext, key: string, emit: () => Promise<unknown>): Promise<unknown> {
    let acked = false;
    const attempt = (n: number): Promise<unknown> =>
      emit()
        .then((r) => notTaken(ctx, key, r))
        .catch(async (err) => {
        if (!acked) throw err;
        if (n >= EMIT_RETRIES || ctx.signal.aborted) {
          this.dedup.delete(key);
          ctx.log('error', `emit failed for ${key}, giving up: ${String(err)}`);
          throw err;
        }
        ctx.log('warn', `emit failed for ${key} after ack, retrying: ${String(err)}`);
        await this.sleep(Math.min(30_000, 1000 * 2 ** n));
        return attempt(n + 1);
      });
    const p = attempt(0);
    p.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<'late'>((resolve) => (timer = setTimeout(() => ((acked = true), resolve('late')), this.cfg.ackTimeoutMs)));
    try {
      const res = await Promise.race([p.then((value) => ({ value }), (err: unknown) => ({ err })), deadline]);
      if (typeof res === 'object' && 'err' in res) {
        this.dedup.delete(key); // let the platform's redelivery retry it
        ctx.log('error', `emit failed for ${key}: ${String(res.err)}`);
        throw res.err;
      }
      return typeof res === 'object' ? res.value : undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  private async onMessage(ctx: ChannelContext, ev: RawMessageEvent): Promise<void> {
    const mid = ev?.message?.message_id;
    if (!mid) return;
    const key = `msg:${mid}`;
    if (this.dedup.has(key)) {
      ctx.log('debug', `dropping redelivered ${key}`);
      return;
    }
    this.dedup.add(key);
    this.learnIds([ev.sender?.sender_id, ...(ev.message?.mentions ?? []).map((m) => m.id)]);
    const fromBot = ev.sender?.sender_type === 'app' || (!!this.botOpenId && ev.sender?.sender_id?.open_id === this.botOpenId);
    let declared: string | undefined;
    try {
      declared = fromBot ? await this.store.get(mid) : undefined;
    } catch (err) {
      this.dedup.delete(key); // not acked: the redelivery must be processed
      throw err;
    }
    const env = mapMessageEvent(ev, { account: ctx.account, botOpenId: this.botOpenId, declared });
    if (!env) {
      this.dedup.delete(key);
      return;
    }
    bounded(this.chatKinds, env.conversation.id, env.conversation.kind === 'dm' ? 'dm' : 'group');
    if (env.conversation.kind === 'dm' && !fromBot) {
      const sid = ev.sender?.sender_id;
      const people = [sid?.union_id, sid?.open_id, sid?.user_id].filter((id): id is string => !!id);
      if (people.length) bounded(this.dmPeople, env.conversation.id, people);
    }
    await this.deliver(ctx, key, () => this.enrichThenEmit(ctx, ev.message.chat_id, env));
  }

  /**
   * Media download, quoted text and sender name need the network, so they run inside the
   * thunk `deliver` waits on: the event is acked by `ackTimeoutMs` even while they continue.
   * Per chat they are chained, so a slow download never lets a later message overtake it.
   */
  private enrichThenEmit(ctx: ChannelContext, chatId: string, env: InboundEnvelope): Promise<unknown> {
    const prev = this.inboundTails.get(chatId) ?? Promise.resolve();
    const ready = prev.then(() => this.enricher.enrich(env, ctx.blobs)).catch(() => env);
    const tail = ready.then(() => undefined);
    this.inboundTails.set(chatId, tail);
    void tail.then(() => {
      if (this.inboundTails.get(chatId) === tail) this.inboundTails.delete(chatId);
    });
    return ready.then((e) => ctx.emit(e));
  }

  /**
   * A person's emoji reaction on one of this bot's messages (`config.reactions`). Apps' reactions
   * (this bot's own acknowledgements among them) are dropped before any lookup; the rest go
   * through `deliver` like messages (acked by `ackTimeoutMs`, the emit retried after it). Per
   * message one at a time, so an add and its removal reach the host in the order they came.
   */
  private async onReaction(ctx: ChannelContext, ev: RawReactionEvent, action: ReactionAction): Promise<void> {
    const mid = ev?.message_id;
    const emoji = ev?.reaction_type?.emoji_type;
    if (!this.cfg.reactions || !mid || !emoji || ev.operator_type !== 'user') return;
    const key = `reaction:${ev.event_id || `${mid}:${senderId(ev.user_id) ?? ''}:${emoji}:${action}:${ev.action_time ?? ''}`}`;
    if (this.dedup.has(key)) {
      ctx.log('debug', `dropping redelivered ${key}`);
      return;
    }
    this.dedup.add(key);
    await this.deliver(ctx, key, () => this.placeThenEmit(ctx, mid, ev, action));
  }

  /** Looks the message up (only this bot's go on), names the person, emits: chained per message. */
  private placeThenEmit(ctx: ChannelContext, messageId: string, ev: RawReactionEvent, action: ReactionAction): Promise<unknown> {
    const prev = this.reactionTails.get(messageId) ?? Promise.resolve();
    const done = prev.then(async () => {
      const at = await this.reactionPlacer.placement(messageId);
      const env = at ? mapReaction(ev, action, at, { account: ctx.account }) : undefined;
      if (!env) return undefined;
      const name = await this.enricher.senderName(env.sender.channelUserId);
      return ctx.emit(name ? { ...env, sender: { ...env.sender, displayName: name } } : env);
    });
    const tail = done.then(() => undefined, () => undefined);
    this.reactionTails.set(messageId, tail);
    void tail.then(() => {
      if (this.reactionTails.get(messageId) === tail) this.reactionTails.delete(messageId);
    });
    return done;
  }

  /**
   * The person a DM the bot opened by their id is with (`SendResult.providerPerson`), as inbound events name them
   * (union_id first, `senderId`): an open_id's union_id from inbound events or contact, and their name from contact
   * (cached). Undefined for a chat id, or when nothing is known beyond the id. Never rejects.
   */
  private async personOf(id: string): Promise<{ channelUserId: string; displayName?: string } | undefined> {
    const type = receiveIdType(id);
    if (type === 'chat_id') return undefined;
    try {
      const c = await this.enricher.contact(id);
      const union = type === 'union_id' ? id : (this.unionIds.get(id) ?? c.unionId);
      // Without a union_id, inbound events name the person by this open_id too.
      if (!union && !c.name) return undefined;
      return { channelUserId: union ?? id, ...(c.name ? { displayName: c.name } : {}) };
    } catch {
      return undefined;
    }
  }

  /**
   * Remember open_ids behind the union/user ids we hand out, for outbound at tags (and the reverse, for history and
   * the person of a DM opened by an open_id): from a message's sender and mentions, or a card click's operator.
   */
  private learnIds(ids: ReadonlyArray<{ open_id?: string; union_id?: string; user_id?: string } | undefined>): void {
    for (const id of ids) {
      if (!id?.open_id) continue;
      if (id.union_id) {
        bounded(this.openIds, id.union_id, id.open_id);
        bounded(this.unionIds, id.open_id, id.union_id);
      }
      if (id.user_id) bounded(this.openIds, id.user_id, id.open_id);
    }
  }

  /**
   * Earlier messages of the thread an @ is in, or of its chat (`ChannelAdapter.history`,
   * `config.historyOnMention`): `im.v1.message.list`, mapped like inbound messages, nothing
   * downloaded. Never rejects: without the permission there is one warning and no history.
   */
  history(env: InboundEnvelope, scope: HistoryScope): Promise<InboundEnvelope[]> {
    return this.historyFetcher.fetch(env, scope).catch((e: unknown) => {
      this.log('warn', `lark history failed: ${e instanceof Error ? e.message : String(e)}`);
      return [];
    });
  }

  private openIdOf(id: string): string | undefined {
    if (id.startsWith('ou_')) return id;
    return this.openIds.get(id);
  }

  /**
   * Host blobs among the attachments are uploaded (image.create / file.create) and
   * replaced by `lark-file:upload/<key>` refs, which `attachmentParts` sends.
   */
  private async uploadAttachments(msg: RenderedMessage): Promise<RenderedMessage> {
    const atts = msg.attachments ?? [];
    if (!atts.some((a) => !a.ref.startsWith('lark-file:'))) return msg;
    const out: NonNullable<RenderedMessage['attachments']> = [];
    for (const a of atts) {
      if (a.ref.startsWith('lark-file:')) {
        out.push(a);
        continue;
      }
      const done = this.uploads.get(a.ref);
      if (done) {
        out.push({ ...a, ...done });
        continue;
      }
      if (!this.blobs) throw new LarkApiError('upload', undefined, `no blob store to read ${a.ref} from`);
      const blob = await this.blobs.get(a.ref);
      const name = a.name ?? blob.name ?? 'file';
      const bytes = Buffer.from(blob.bytes);
      const im = this.client.im.v1;
      const image = a.mime.startsWith('image/') && a.mime !== 'image/svg+xml' && bytes.byteLength <= 10 * 1024 * 1024;
      let up: { ref: string; mime: string };
      if (image) {
        if (!im.image) throw new LarkApiError('image.create', undefined, 'client has no im.v1.image');
        const r = await this.api('image.create', async () => (await im.image!.create({ data: { image_type: 'message', image: bytes } })) ?? {});
        const key = r.image_key ?? r.data?.image_key;
        if (!key) throw new LarkApiError('image.create', undefined, 'no image_key returned');
        up = { ref: `lark-file:upload/${key}`, mime: a.mime };
      } else {
        if (!im.file) throw new LarkApiError('file.create', undefined, 'client has no im.v1.file');
        const fileType = larkFileType(name, a.mime);
        const r = await this.api('file.create', async () => (await im.file!.create({ data: { file_type: fileType, file_name: name, file: bytes } })) ?? {});
        const key = r.file_key ?? r.data?.file_key;
        if (!key) throw new LarkApiError('file.create', undefined, 'no file_key returned');
        // Only opus uploads can go out as an audio message; everything else is a file message.
        up = { ref: `lark-file:upload/${key}`, mime: fileType === 'opus' ? 'audio/opus' : 'application/octet-stream' };
      }
      bounded(this.uploads, a.ref, up);
      out.push({ ...a, ...up });
    }
    return { ...msg, attachments: out };
  }

  private async onCardAction(ctx: ChannelContext, ev: RawCardActionEvent): Promise<Record<string, unknown>> {
    const key = `card:${ev?.event_id ?? ev?.token ?? ''}`;
    if (key !== 'card:') {
      if (this.dedup.has(key)) return {};
      this.dedup.add(key);
    }
    this.learnIds([ev?.operator]);
    const env = mapCardAction(ev, { account: ctx.account });
    if (env) {
      const result = await this.deliver(ctx, key, () => ctx.emit(env)) as EmitResult | undefined;
      const actionId = (env.content[0]?.type === 'event' ? env.content[0].data.actionId : undefined);
      if (typeof actionId === 'string' && actionId.startsWith('ask:') && result?.actionResult) {
        const outcome = result.actionResult;
        const content = outcome.ok ? '答案已提交' : outcome.reason === 'not_eligible' ? '你没有权限回答此问题'
          : outcome.reason === 'request_expired' ? (outcome.message ?? 'Request expired; send a message to resume')
          : outcome.reason === 'already_resolved_or_unknown_request' ? '问题已结束，请勿重复提交'
          : outcome.reason?.startsWith('bad_answer:') ? '请填写全部答案后重试' : '提交失败，请重试';
        return { toast: { type: outcome.ok ? 'success' : 'error', content } };
      }
      if (typeof actionId === 'string' && actionId.startsWith('req:') && result?.actionResult) {
        const outcome = result.actionResult;
        const content = outcome.ok ? '已处理'
          : outcome.reason === 'not_eligible' ? '你没有权限操作此请求'
          : outcome.reason === 'request_expired' ? (outcome.message ?? 'Request expired; send a message to resume')
          : outcome.reason === 'already_resolved' || outcome.reason === 'unknown_request' ? '请求已结束'
          : '操作失败，请重试';
        return { toast: { type: outcome.ok ? 'success' : 'error', content } };
      }
    }
    return {};
  }

  // ---- outbound ---------------------------------------------------------------------------

  private async api<T extends { code?: number; msg?: string }>(op: string, call: () => Promise<T>): Promise<T> {
    let res: T;
    try {
      res = await call();
    } catch (err) {
      throw new LarkApiError(op, errCode(err), err instanceof Error ? err.message : String(err));
    }
    if (res?.code) throw new LarkApiError(op, res.code, res.msg ?? 'unknown error');
    return res;
  }

  /** One platform message: its id, topic (`thread_id`), and canonical chat (`chat_id`) when Lark says. */
  private async sendOne(route: ReplyRoute, out: OutMessage, uuid: string): Promise<{ id?: string; threadId?: string; conversationId?: string }> {
    const msg = this.client.im.v1.message;
    const res = route.replyToMessageId
      ? await this.api('message.reply', () =>
          msg.reply({
            data: { content: out.content, msg_type: out.msg_type, reply_in_thread: !!route.threadId, uuid },
            path: { message_id: route.replyToMessageId! },
          }),
        )
      : await this.api('message.create', () =>
          msg.create({
            data: { receive_id: route.conversationId, msg_type: out.msg_type, content: out.content, uuid },
            params: { receive_id_type: receiveIdType(route.conversationId) },
          }),
        );
    const threadId = res.data?.thread_id || undefined;
    const conversationId = res.data?.chat_id || undefined;
    return { id: res.data?.message_id, ...(threadId ? { threadId } : {}), ...(conversationId ? { conversationId } : {}) };
  }

  private attachmentParts(msg: RenderedMessage): { out: OutMessage; kind: MsgKind }[] {
    const parts: { out: OutMessage; kind: MsgKind }[] = [];
    for (const a of msg.attachments ?? []) {
      const m = /^lark-file:[^/]+\/(.+)$/.exec(a.ref);
      if (!m) continue; // blobs the host holds must be uploaded by the host; only Lark keys can be forwarded
      const key = m[1]!;
      const isImage = a.mime.startsWith('image/');
      const isAudio = a.mime.startsWith('audio/');
      parts.push(
        isImage
          ? { out: { msg_type: 'image', content: JSON.stringify({ image_key: key }) }, kind: 'text' }
          : { out: { msg_type: isAudio ? 'audio' : 'file', content: JSON.stringify({ file_key: key }) }, kind: 'text' },
      );
    }
    return parts;
  }

  /** Render one RenderedMessage into the ordered platform messages; the primary one is the editable body. */
  private plan(msg: RenderedMessage): { parts: { out: OutMessage; kind: MsgKind }[]; primary: number } {
    const parts: { out: OutMessage; kind: MsgKind }[] = [];
    const mentions = neutral<MentionsData>(msg, MENTIONS_KEY);
    const choice = neutral<ChoiceData>(msg, CHOICE_KEY);
    const question = neutral<QuestionData>(msg, QUESTION_KEY);
    if (!msg.text.trim() && msg.attachments?.length && !needsCard(msg) && !isLarkCard(msg.channelData)) {
      // A bare file: no empty text message in front of it.
      const files = this.attachmentParts(msg);
      return { parts: files, primary: 0 };
    } else if (question?.questions?.length && question.actionId) {
      const card = questionFormCard(question);
      if (Buffer.byteLength(JSON.stringify(card)) <= this.cfg.maxCardBytes) parts.push({ out: cardMessage(card), kind: 'card' });
      else parts.push({ out: textMessage(msg.text), kind: 'text' });
    } else if (choice?.multi && msg.actions?.length) {
      parts.push({ out: cardMessage(choiceFormCard(choice)), kind: 'card' });
    } else if (mentions && !needsCard(msg)) {
      parts.push({ out: mentionMessage(mentions, (id) => this.openIdOf(id)), kind: 'text' });
    } else if (isLarkCard(msg.channelData)) {
      parts.push({ out: cardMessage(msg.channelData), kind: 'card' });
    } else if (needsCard(msg)) {
      const hasBody = (msg.sections ?? []).some((s) => s.kind === 'body');
      const chunks = hasBody ? [msg.text] : splitText(msg.text, this.cfg.maxChars);
      for (const chunk of chunks.slice(0, -1)) {
        // A long card's earlier parts go through message.create as text/post, not card Markdown.
        const text = msg.resolveMentions ? chunk.replace(/<at id=([\w.-]+)><\/at>/g, '<at user_id="$1"></at>') : chunk;
        const out = textMessage(text);
        parts.push({ out, kind: out.msg_type === 'post' ? 'post' : 'text' });
      }
      const last = chunks[chunks.length - 1] ?? '';
      parts.push({ out: cardMessage(fitCard(msg, hasBody ? '' : last, this.cfg.maxCardBytes)), kind: 'card' });
    } else {
      for (const c of splitText(msg.text, this.cfg.maxChars)) {
        const out = textMessage(c);
        parts.push({ out, kind: out.msg_type === 'post' ? 'post' : 'text' });
      }
    }
    const primary = parts.length - 1;
    parts.push(...this.attachmentParts(msg));
    return { parts, primary };
  }

  /**
   * This app sends only to routes of its own account: with several bots in one
   * daemon, a route of another account sent from here would come from the wrong bot
   * (decision 8). Not retryable; before `start` there is no account to compare.
   */
  private ownRoute(op: string, route: ReplyRoute): void {
    if (!this.started || route.account === this.account) return;
    throw Object.assign(new LarkApiError(op, undefined, `route of account ${JSON.stringify(route.account)} given to the bot of account ${JSON.stringify(this.account)}`), { retryable: false });
  }

  send(route: ReplyRoute, msg: RenderedMessage, op: SendOp): Promise<SendResult> {
    try {
      this.ownRoute('send', route);
    } catch (e) {
      return Promise.reject(e);
    }
    const prior = this.sends.get(op.operationId);
    if (prior) return prior;
    const process = this.useProcess(route, msg);
    // Process `off`: what the turn may show (only 「处理中…」 while it runs; its final answer or how it ended).
    const shown = process ? msg : this.flat(route, msg);
    const plain = this.plainReply(shown) && !isLarkCard(msg.channelData);
    const run = (async () => {
      // The turn can finish while its delayed card is queued. A plain final reply must settle
      // the earlier bubble because there will be no process card to finalize it.
      if (!process && msg.progress && !['running', 'requires_action'].includes(msg.progress.status) &&
          this.previews.has(this.previewKey(route, msg.progress.turnId))) {
        await this.previewProgress(route, msg.progress, true);
      }
      const res = await (process
        ? this.sendProcess(route, msg, op)
        : this.doSend(route, plain ? {
          text: shown.text,
          ...(msg.attachments && { attachments: msg.attachments }),
          ...(shown.resolveMentions && { resolveMentions: true, channelData: shown.channelData }),
        } : shown, op));
      const person = await this.personOf(route.conversationId);
      return person ? { ...res, providerPerson: person } : res;
    })();
    this.sends.set(op.operationId, run);
    if (this.sends.size > BOUND) {
      const oldest = this.sends.keys().next();
      if (!oldest.done) this.sends.delete(oldest.value);
    }
    run.catch(() => this.sends.delete(op.operationId)); // a failed op may be retried with the same uuids
    return run;
  }

  private async doSend(route: ReplyRoute, input: RenderedMessage, op: SendOp): Promise<SendResult> {
    const uploaded = await this.uploadAttachments(input);
    const msg = await this.withMentions(route, uploaded, needsCard(uploaded) || isLarkCard(uploaded.channelData));
    const { parts, primary } = this.plan(msg);
    let providerMessageId: string | undefined;
    let providerThreadId: string | undefined;
    let providerConversationId: string | undefined;
    const all: string[] = [];
    for (const [i, p] of parts.entries()) {
      // Same operationId -> same uuid per part, so Lark itself drops a duplicate within its dedup window.
      const { id, threadId, conversationId } = await this.sendOne(route, p.out, uuidFor(this.account, op.operationId, i));
      providerThreadId ??= threadId;
      providerConversationId ??= conversationId;
      if (id) all.push(id);
      if (id && op.as) await this.store.set(id, op.as);
      if (i === primary) {
        providerMessageId = id;
        if (id) bounded(this.kinds, id, p.kind);
      }
    }
    // Every part (split text, images, files) is ours: the outbound index recognises each one coming back (ID-8).
    return {
      ...(providerMessageId ? { providerMessageId } : {}),
      ...(all.length > 1 ? { providerMessageIds: all } : {}),
      ...(providerThreadId ? { providerThreadId } : {}),
      ...(providerConversationId ? { providerConversationId } : {}),
    };
  }

  /** Serialise edits per message and keep `gap` ms between two of them. */
  private serial<T>(id: string, fn: () => Promise<T>, gap = this.cfg.editMinIntervalMs): Promise<T> {
    const prev = this.tails.get(id) ?? Promise.resolve();
    const run = prev.then(async () => {
      const wait = (this.lastPatchAt.get(id) ?? -Infinity) + gap - this.now();
      if (wait > 0) await this.sleep(wait);
      try {
        return await fn();
      } finally {
        bounded(this.lastPatchAt, id, this.now());
      }
    });
    bounded(this.tails, id, run.then(() => undefined, () => undefined));
    return run;
  }

  private withMentions(route: ReplyRoute, msg: RenderedMessage, card: boolean) {
    return inlineMentions(msg, route, this.client, card, (user) => this.openIdOf(user), (warning) => this.log('warn', warning));
  }

  private async patch(route: ReplyRoute, id: string, input: RenderedMessage): Promise<void> {
    const api = this.client.im.v1.message;
    let kind = this.kinds.get(id);
    // After a restart the outgoing id can be known to the outbox but not to this adapter.
    if (!kind && input.resolveMentions) {
      try {
        const result = await this.api('message.get', () => api.get({ path: { message_id: id } }));
        const type = result.data?.items?.find((i) => i.message_id === id)?.msg_type;
        if (type === 'text' || type === 'post') kind = type;
      } catch {
        this.log('warn', 'Cannot read the outgoing message type. Trying the existing card edit path.');
      }
    }
    kind ??= 'card';
    const msg = await this.withMentions(route, input, kind === 'card' || kind === 'cardkit');
    if (kind === 'card' || kind === 'cardkit') {
      const question = neutral<QuestionData>(msg, QUESTION_KEY);
      const card = question?.questions?.length && question.actionId ? questionFormCard(question)
        : isLarkCard(msg.channelData) ? msg.channelData : fitCard(msg, msg.text, this.cfg.maxCardBytes);
      await this.api('message.patch', () => api.patch({ data: { content: JSON.stringify(card) }, path: { message_id: id } }));
    } else {
      const out = textMessage(splitText(msg.text, this.cfg.maxChars)[0] ?? '');
      await this.api('message.update', () =>
        api.update({ data: { msg_type: out.msg_type, content: out.content }, path: { message_id: id } }),
      );
    }
  }

  /** Streaming updates: the target must have been sent as a card (`sections`/`actions`/`link`/`channelData`/`progress`). */
  async edit(route: ReplyRoute, providerMessageId: string, msg: RenderedMessage, op: SendOp & { sequence: number }): Promise<void> {
    this.ownRoute('edit', route);
    const proc = this.isProcessMessage(route, providerMessageId, msg);
    const gap = this.procs.get(providerMessageId)?.level === 'stream' ? this.cfg.streamTextIntervalMs : this.cfg.editMinIntervalMs;
    await this.serial(
      providerMessageId,
      async () => {
        const last = this.lastSeq.get(providerMessageId);
        if (last !== undefined && op.sequence <= last) return; // stale or duplicate edit
        bounded(this.lastSeq, providerMessageId, op.sequence);
        if (proc) await this.editProcess(route, providerMessageId, msg, false);
        else await this.patch(route, providerMessageId, this.flat(route, msg));
      },
      gap,
    );
  }

  async finalize(route: ReplyRoute, providerMessageId: string, msg: RenderedMessage): Promise<void> {
    this.ownRoute('finalize', route);
    const proc = this.isProcessMessage(route, providerMessageId, msg);
    await this.serial(providerMessageId, () => (proc ? this.editProcess(route, providerMessageId, msg, true) : this.patch(route, providerMessageId, this.flat(route, msg))));
    this.forget(providerMessageId);
  }

  async retract(route: ReplyRoute, providerMessageId: string, outcome: string): Promise<void> {
    this.ownRoute('retract', route);
    await this.serial(providerMessageId, async () => {
      const st = this.procs.get(providerMessageId);
      if (st?.card && st.level !== 'patch') {
        if (st.level === 'stream') await st.card.settings({ config: { streaming_mode: false } }).catch(() => undefined);
        await st.card.update(outcomeCard(outcome));
      } else if ((this.kinds.get(providerMessageId) ?? 'card') !== 'text' && this.kinds.get(providerMessageId) !== 'post') {
        await this.api('message.patch', () =>
          this.client.im.v1.message.patch({
            data: { content: JSON.stringify(outcomeCard(outcome)) },
            path: { message_id: providerMessageId },
          }),
        );
      } else await this.patch(route, providerMessageId, { text: outcome });
    });
    this.forget(providerMessageId);
  }

  private forget(id: string): void {
    this.tails.delete(id);
    this.lastPatchAt.delete(id);
    this.lastSeq.delete(id);
    this.procs.delete(id);
  }

  /**
   * A group with the bot in it (`POST /im/v1/chats`, the bot made a manager): needs
   * `im:chat:create` (or `im:chat`). `uuid` from the operationId: Lark makes at most one group
   * per uuid within an hour. Members by union_id / open_id / user_id, as the ids look.
   */
  async createConversation(account: string, spec: ConversationSpec): Promise<{ conversationId: string }> {
    if (this.started && account !== this.account) {
      throw Object.assign(new LarkApiError('chat.create', undefined, `account ${JSON.stringify(account)} given to the bot of account ${JSON.stringify(this.account)}`), { retryable: false });
    }
    const ids = [...new Set([...(spec.owner ? [spec.owner] : []), ...spec.members])];
    const kinds = new Set(ids.map(userIdType));
    if (kinds.size > 1) throw new LarkApiError('chat.create', undefined, 'members must all be union_ids, open_ids or user_ids');
    const type = [...kinds][0] ?? 'open_id';
    const uuid = uuidFor(this.account, `chat:${spec.operationId}`, 0);
    const res = await this.api('chat.create', async () =>
      (await this.client.request({
        method: 'POST',
        url: '/open-apis/im/v1/chats',
        params: { user_id_type: type, set_bot_manager: true, uuid },
        data: {
          name: spec.name,
          ...(spec.description ? { description: spec.description } : {}),
          ...(spec.owner ? { owner_id: spec.owner } : {}),
          ...(ids.length ? { user_id_list: ids } : {}),
          chat_mode: 'group',
          chat_type: 'private',
        },
      })) as { code?: number; msg?: string; data?: { chat_id?: string } },
    );
    const conversationId = res.data?.chat_id;
    if (!conversationId) throw new LarkApiError('chat.create', undefined, 'no chat_id returned');
    bounded(this.chatKinds, conversationId, 'group');
    return { conversationId };
  }

  async reconcile(_route: ReplyRoute, providerMessageId: string): Promise<'alive' | 'gone'> {
    try {
      const res = await this.api('message.get', () => this.client.im.v1.message.get({ path: { message_id: providerMessageId } }));
      const item = res.data?.items?.[0];
      return !item || item.deleted ? 'gone' : 'alive';
    } catch (err) {
      if (err instanceof LarkApiError && err.code !== undefined && this.cfg.goneCodes.includes(err.code)) return 'gone';
      throw err;
    }
  }

  /** The sender declared for a message this adapter sent, if the store knows it. */
  declaredSenderOf(providerMessageId: string): Promise<string | undefined> | string | undefined {
    return this.store.get(providerMessageId);
  }

  /** Resolves once every thinking bubble request in flight has settled (tests, shutdown). */
  async settled(): Promise<void> {
    while (this.cotTasks.size) await Promise.all([...this.cotTasks]);
  }

  // ---- bubbles left open by an earlier process ---------------------------------------------

  private bubbleDir(): string | undefined {
    return this.stateDir ? join(this.stateDir, 'open-bubbles') : undefined;
  }

  private markBubble(b: OpenBubble): void {
    // A thinking bubble is a message in the chat: never part of the conversation's history.
    bounded(this.bubbleMessages, b.messageId, true);
    const dir = this.bubbleDir();
    if (!dir) return;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, `${encodeURIComponent(b.cotId)}.json`), JSON.stringify(b), { mode: 0o600 });
    } catch (e) {
      this.log('warn', `recording open thinking bubble ${b.cotId}: ${(e as Error).message}`);
    }
  }

  private unmarkBubble(cotId: string): void {
    const dir = this.bubbleDir();
    if (dir) rmSync(join(dir, `${encodeURIComponent(cotId)}.json`), { force: true });
  }

  /** At start: close the bubbles the previous process left open (it stopped mid-turn). */
  private async sweepOpenBubbles(): Promise<void> {
    const dir = this.bubbleDir();
    if (!dir) return;
    let files: string[];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.json'));
    } catch {
      return;
    }
    for (const f of files) {
      const p = join(dir, f);
      let b: OpenBubble | undefined;
      try {
        b = JSON.parse(readFileSync(p, 'utf8')) as OpenBubble;
      } catch {
        rmSync(p, { force: true });
        continue;
      }
      const ok = await closeOpenBubble(this.client, b, { locale: this.cfg.locale, timeoutMs: this.cfg.processRequestTimeoutMs, now: this.now });
      this.log(ok ? 'info' : 'warn', `${ok ? 'closed' : 'could not close'} thinking bubble ${b.cotId} left open by an earlier process`);
      rmSync(p, { force: true });
    }
  }

  // ---- acknowledgements --------------------------------------------------------------------

  /**
   * A reaction on the inbound message: `working`, then `done` / `failed`, or removed (`none`).
   * One per message: the previous one goes first. Cosmetic, never throws; a missing permission
   * turns them off for this app.
   */
  async acknowledge(_route: ReplyRoute, messageId: string, state: AckState): Promise<void> {
    const api = this.client.im.v1.messageReaction;
    if (!api || this.acksOff) return;
    await this.serial(
      `ack:${messageId}`,
      async () => {
        try {
          const prev = this.ackReactions.get(messageId);
          if (prev) {
            this.ackReactions.delete(messageId);
            await this.api('messageReaction.delete', () => api.delete({ path: { message_id: messageId, reaction_id: prev } }));
          }
          if (state === 'none') return;
          const res = await this.api('messageReaction.create', () => api.create({ path: { message_id: messageId }, data: { reaction_type: { emoji_type: this.cfg.ackEmoji[state] } } }));
          if (res.data?.reaction_id) bounded(this.ackReactions, messageId, res.data.reaction_id);
        } catch (err) {
          if (isPermissionError(err)) {
            this.acksOff = true;
            this.log('warn', `lark reactions not permitted (add im:message.reactions:write_only to the app); acknowledgements off: ${(err as Error).message}`);
          } else this.log('warn', `lark reaction on ${messageId} failed: ${(err as Error).message}`);
        }
      },
      0,
    ).catch(() => undefined);
  }

  // ---- process cards ----------------------------------------------------------------------

  private anyProcess(): boolean {
    const { process, processByChat } = this.cfg;
    return [process, processByChat.dm ?? process, processByChat.group ?? process].some((m) => m !== 'off');
  }

  /**
   * A chat's process mode: its kind's; a chat whose kind is not learnt yet gets the strictest
   * configured (fail closed); with `processDmUsers`, `off` unless it is a group or the DM of someone listed.
   */
  private processFor(route: ReplyRoute): ProcessMode {
    if (this.processWithheld(route)) return 'off';
    const kind = this.chatKinds.get(route.conversationId);
    return kind ? (this.cfg.processByChat[kind] ?? this.cfg.process) : unknownChatProcess(this.cfg);
  }

  /**
   * `processDmUsers`: whether this chat shows no process because it may be a DM of someone not
   * listed — a DM whose person is not listed or not known, or a chat whose kind is not known yet.
   */
  private processWithheld(route: ReplyRoute): boolean {
    const listed = this.cfg.processDmUsers;
    if (!listed) return false;
    const kind = this.chatKinds.get(route.conversationId);
    if (kind === 'group') return false;
    const people = kind === 'dm' ? this.dmPeople.get(route.conversationId) : undefined;
    return !people?.some((id) => listed.has(id));
  }

  /**
   * A flat card in a chat that shows no process (`processFor` is `off`: a group with `group: off`,
   * the DM of someone not listed in `processDmUsers`, a chat not learnt yet).
   *
   * While its turn runs (`progress` `running` / `requires_action`) the card says only 「处理中…」:
   * not the text so far (`text` is everything the model said, also what it says before a tool
   * call, e.g. 「我先翻一下小红和小明的私聊。」, until the final answer replaces it), not the status
   * line the compositor wrote (`▶ <tool title>`, the headline: a harness's narration, a tool
   * summary), no plan (`details`). The answer comes when the turn ends. An ask (approval:
   * `requires_action`, its status line and buttons) shows under it; a question is its own message.
   * It stays a card (a `body`), so the buttons and the end can come on it.
   *
   * When the turn ended: its final answer (`progress.finalAnswer`), how it ended and the buttons;
   * no plan. Without a final answer — it failed or was interrupted (also with a final snapshot: an
   * idle-deadline stop's is what it said so far and a notice, HC-8), its outcome is unknown, or it
   * completed saying nothing a harness took as its answer — `text` is what was said along the way:
   * the card says only how it ended (「没答完」, 「被打断了」…), as its body and summary.
   *
   * Standalone cards without `progress` are left untouched so their `status` / `details`
   * sections are not overwritten as a running turn.
   */
  private flat(route: ReplyRoute, msg: RenderedMessage): RenderedMessage {
    if (this.processFor(route) !== 'off') return msg;
    const status = msg.progress?.status;
    const working = labels(this.cfg.locale).working;
    if (status === 'running' || status === 'requires_action') {
      const asks = status === 'requires_action' ? (msg.sections ?? []).filter((s) => s.kind === 'status') : [];
      return { ...msg, text: working, sections: [{ kind: 'body', text: working }, ...asks] };
    }
    if (status !== undefined && !msg.progress!.finalAnswer) {
      const ended = labels(this.cfg.locale).ended[status];
      return { ...msg, text: ended, sections: [{ kind: 'body', text: ended }] };
    }
    if (status === undefined || !msg.sections?.length) return msg;
    const sections = msg.sections.flatMap((s) => (s.kind === 'details' ? [] : [s]));
    return { ...msg, sections };
  }

  private useProcess(route: ReplyRoute, msg: RenderedMessage): boolean {
    return this.processFor(route) !== 'off' && !!msg.progress && !isLarkCard(msg.channelData) && !this.plainReply(msg);
  }

  /**
   * `look: chat`: a reply whose first message is already its last, done well and with nothing
   * to click, goes as a plain text (or rich text) message, like a person's.
   */
  private plainReply(msg: RenderedMessage): boolean {
    const text = msg.text.trim();
    return this.cfg.look === 'chat' && msg.progress?.status === 'completed' && !msg.actions?.length &&
      !!text && text.length <= Math.min(this.cfg.maxChars, 4000) &&
      !/^\s*(?:```|~~~)/m.test(text) && !/\|[^\n]*\|\s*\n\s*\|[\s:|-]+\|/.test(text);
  }

  private isProcessMessage(route: ReplyRoute, id: string, msg: RenderedMessage): boolean {
    if (this.procs.has(id)) return true;
    const kind = this.kinds.get(id);
    return this.useProcess(route, msg) && kind !== 'text' && kind !== 'post';
  }

  private floorOf(route: ReplyRoute): CardLevel {
    let level: CardLevel = this.client.cardkit ? 'stream' : 'patch';
    const now = this.now();
    for (const key of ['app', `chat:${route.conversationId}`]) {
      const f = this.cardFloor.get(key);
      if (!f) continue;
      if (f.until <= now) this.cardFloor.delete(key);
      else if (LEVEL_RANK[f.level] > LEVEL_RANK[level]) level = f.level;
    }
    return level;
  }

  private cotAllowed(route: ReplyRoute): boolean {
    const now = this.now();
    for (const key of ['app', `chat:${route.conversationId}`]) {
      const until = this.cotOff.get(key);
      if (until === undefined) continue;
      if (until <= now) this.cotOff.delete(key);
      else return false;
    }
    return true;
  }

  /** Remember that `failed` did not work for this chat (or the whole app, for permission errors). */
  private degrade(route: ReplyRoute, failed: CardLevel | 'cot', err: unknown): void {
    const key = isPermissionError(err) ? 'app' : `chat:${route.conversationId}`;
    const until = this.now() + this.cfg.degradeTtlMs;
    this.log('warn', `lark ${failed === 'cot' ? 'thinking bubble' : `${failed} card`} failed for ${key}, degrading: ${String((err as Error)?.message ?? err)}`);
    if (failed === 'cot') {
      bounded(this.cotOff, key, until);
      return;
    }
    const next: CardLevel = failed === 'stream' ? 'update' : 'patch';
    const prior = this.cardFloor.get(key);
    if (!prior || prior.until <= this.now() || LEVEL_RANK[next] >= LEVEL_RANK[prior.level]) bounded(this.cardFloor, key, { level: next, until });
  }

  private newState(route: ReplyRoute, progress: ProgressView, level: CardLevel): ProcState {
    const process = this.processFor(route);
    const mode = process === 'off' ? 'panels' : process;
    const st: ProcState = { route, level, mode, sent: new Map(), panels: new Set(), actions: [], lastAuxAt: this.now() };
    // A turn whose first message is already its last (it ended quickly) gets no bubble.
    const running = progress.status === 'running' || progress.status === 'requires_action';
    if (mode !== 'panels' && running && this.cotAllowed(route)) {
      st.cot = new CotBubble({
        client: this.client,
        route,
        turnId: progress.turnId,
        locale: this.cfg.locale,
        timeoutMs: this.cfg.processRequestTimeoutMs,
        now: this.now,
        log: (m) => this.log('warn', m),
        onCreateFailed: (err) => this.degrade(route, 'cot', err),
        onOpened: (b) => this.markBubble(b),
        onClosed: (id) => this.unmarkBubble(id),
      });
    }
    return st;
  }

  private previewKey(route: ReplyRoute, turnId: string): string {
    return `${routeKey(route)}\u0000${turnId}`;
  }

  /** Native CoT can precede the reply card. An empty process leaves the chat quiet. */
  async previewProgress(route: ReplyRoute, p: ProgressView, final: boolean): Promise<void> {
    this.ownRoute('previewProgress', route);
    const key = this.previewKey(route, p.turnId);
    let st = this.previews.get(key);
    if (final) {
      if (st?.cot && (st.cot.created || st.cot.opening)) this.feedCot(st, p, true);
      this.previews.delete(key);
      return;
    }
    if (this.processFor(route) === 'off' || this.processFor(route) === 'panels') return;
    if (!st) {
      st = this.newState(route, p, this.floorOf(route));
      this.previews.set(key, st);
    }
    if (!st.cot || !this.cotDue(p)) return;
    const hasProcess = p.steps.some((s) => s.kind === 'tool' || !!s.text.trim());
    if (!st.cot.created && !hasProcess) return;
    if (!st.cot.created && !st.cot.opening) {
      const task = st.cot.open().finally(() => this.cotTasks.delete(task));
      this.cotTasks.add(task);
    }
    this.feedCot(st, p, false);
  }

  /** `cotOn: tool`: a turn that only thinks and answers shows no bubble. */
  private cotDue(p: ProgressView): boolean {
    return this.cfg.cotOn === 'turn' || p.steps.some((s) => s.kind === 'tool');
  }

  private feedCot(st: ProcState, p: ProgressView, final: boolean): void {
    if (!st.cot) return;
    if (!st.cot.created && !this.cotDue(p)) return;
    if (!final) return st.cot.push(p);
    const task = st.cot.finish(p).finally(() => this.cotTasks.delete(task));
    this.cotTasks.add(task);
  }

  private model(msg: RenderedMessage, p: ProgressView, st: ProcState): ProcessModel {
    const base = {
      locale: this.cfg.locale,
      style: this.cfg.style,
      look: this.cfg.look,
      processElsewhere: st.mode === 'cot' || (!!st.cot && !st.cot.failed),
      maxEntries: this.cfg.processMaxEntries,
      panelMaxChars: this.cfg.processPanelMaxChars,
      now: this.now(),
    };
    const budget = st.level === 'patch' ? this.cfg.maxCardBytes : this.cfg.maxCardKitBytes;
    // Answer budget = card budget minus everything else on the card.
    const rest = Buffer.byteLength(JSON.stringify(processCard(buildModel({ ...msg, text: '' }, { ...p, answer: '' }, { ...base, answerBytes: 1 }), { streaming: true })));
    return buildModel(msg, p, { ...base, answerBytes: Math.max(1000, budget - rest - 1000) });
  }

  private static progressFor(msg: RenderedMessage, final: boolean): ProgressView {
    return msg.progress ?? { turnId: '', status: final ? 'completed' : 'running', steps: [], answer: msg.text, answerFinal: final };
  }

  private async sendProcess(route: ReplyRoute, msg: RenderedMessage, op: SendOp): Promise<SendResult> {
    const p = msg.progress!;
    const previewKey = this.previewKey(route, p.turnId);
    const preview = this.previews.get(previewKey);
    const uuid = uuidFor(this.account, op.operationId, 0);
    const prior = this.pendingProcs.get(op.operationId);
    let level = prior?.level ?? this.floorOf(route);
    const st = prior?.st ?? preview ?? this.newState(route, p, level);
    const pending = prior ?? { st };
    if (op.replay) {
      // Recovery replay: never open a second non-deduplicated thinking bubble.
      st.cot = undefined;
    }
    if (!prior) {
      bounded(this.pendingProcs, op.operationId, pending);
      // Without an earlier preview, open the bubble before the card. A preview is already
      // opening independently, so its request must not hold up the reply card.
      if (!preview && st.cot && this.cotDue(p)) await st.cot.open();
    }
    this.feedCot(st, p, false);
    let id: string | undefined;
    let threadId: string | undefined;
    let conversationId: string | undefined;
    while (id === undefined) {
      if (level === 'patch') {
        st.level = 'patch';
        pending.level = 'patch';
        const card = fitProcessCard(this.model(msg, p, st), this.cfg.maxCardBytes);
        st.lastCard = JSON.stringify(card);
        ({ id, threadId, conversationId } = await this.sendOne(route, cardMessage(card), uuid));
        if (id) bounded(this.kinds, id, 'card');
        break;
      }
      st.level = level;
      let card: CardKitCard;
      try {
        // A card already sent under this uuid (reply lost in transit) is the one the message shows.
        if (pending.card && pending.level === level) card = pending.card;
        else {
          const shown = this.model(msg, p, st);
          card = await CardKitCard.create(this.client.cardkit!.v1, processCard(shown, { streaming: level === 'stream' }), {
            timeoutMs: this.cfg.processRequestTimeoutMs,
            sleep: this.sleep,
          });
          Object.assign(pending, { card, level, shown });
        }
      } catch (err) {
        this.degrade(route, level, err);
        level = level === 'stream' ? 'update' : 'patch';
        continue;
      }
      try {
        ({ id, threadId, conversationId } = await this.sendOne(route, { msg_type: 'interactive', content: JSON.stringify({ type: 'card', data: { card_id: card.cardId } }) }, uuid));
      } catch (err) {
        // Only an explicit rejection is safe to retry as another message under the same uuid.
        if (!(err instanceof LarkApiError) || err.code === undefined) throw err;
        this.degrade(route, 'update', err);
        level = 'patch';
        continue;
      }
      st.card = card;
      if (id) bounded(this.kinds, id, 'cardkit');
    }
    if (!id) {
      this.pendingProcs.delete(op.operationId);
      return {};
    }
    if (op.as) await this.store.set(id, op.as);
    let cacheProc = true;
    if (op.replay && st.card && this.client.cardkit?.v1) {
      // A uuid-deduplicated replay may return a pre-crash message_id bound to an earlier card_id.
      // Verify the attached card_id via idConvert before caching, or omit caching so edit/finalize adopts via recover().
      try {
        const res = await this.api('cardkit.card.idConvert', () => this.client.cardkit!.v1.card.idConvert({ data: { message_id: id! } }));
        const boundCardId = res.data?.card_id;
        if (boundCardId && boundCardId !== st.card.cardId) {
          st.card = CardKitCard.adopt(this.client.cardkit.v1, boundCardId, { timeoutMs: this.cfg.processRequestTimeoutMs, sleep: this.sleep });
          st.level = 'update';
        } else if (!boundCardId) {
          cacheProc = false;
        }
      } catch {
        cacheProc = false;
      }
    } else if (op.replay && level === 'patch') {
      // Do not assume patch-level if the pre-crash message was a CardKit card; let edit/finalize adopt via recover().
      cacheProc = false;
    }
    if (cacheProc) bounded(this.procs, id, st);
    this.previews.delete(previewKey);
    // Sent already done (no edit or finalize will follow): the bubble settles now, and an answer too long for the card goes on in more messages.
    const first = (st.card && st.card === pending.card && pending.shown) || this.model(msg, p, st);
    if (first.done) {
      this.feedCot(st, p, true);
      await this.sendOverflow(route, id, first, `${op.operationId}:overflow`);
    }
    // A reused card shows what it was created with, so the first edit sends the differences from that.
    this.initSent(st, first);
    for (const [i, part] of this.attachmentParts(msg).entries()) await this.sendOne(route, part.out, uuidFor(this.account, op.operationId, i + 1));
    this.pendingProcs.delete(op.operationId);
    return { providerMessageId: id, ...(threadId ? { providerThreadId: threadId } : {}), ...(conversationId ? { providerConversationId: conversationId } : {}) };
  }

  /** What a freshly created card already shows, so the first edit only sends differences. */
  private initSent(st: ProcState, m: ProcessModel): void {
    st.sent.set(EL.status, m.banner);
    st.sent.set(EL.answer, m.answer);
    st.sent.set(EL.footer, m.footer);
    for (const panel of m.panels) {
      st.panels.add(panel.key);
      st.sent.set(EL.panelBody(panel.key), panel.body);
    }
    st.actions = m.actions.map((a) => a.id);
  }

  /** A process message this process did not send (restart): patch it, or take over its CardKit card. */
  private async recover(route: ReplyRoute, id: string, msg: RenderedMessage, p: ProgressView): Promise<ProcState> {
    const st = this.newState(route, p, 'patch');
    st.cot = undefined; // the bubble of a turn we lost track of cannot be resumed
    const card = JSON.stringify(fitProcessCard(this.model(msg, p, st), this.cfg.maxCardBytes));
    try {
      await this.api('message.patch', () => this.client.im.v1.message.patch({ data: { content: card }, path: { message_id: id } }));
      st.lastCard = card;
    } catch (err) {
      const kit = this.client.cardkit?.v1;
      if (!kit || !(err instanceof LarkApiError) || err.code === undefined) throw err;
      const res = await this.api('cardkit.card.idConvert', () => kit.card.idConvert({ data: { message_id: id } }));
      if (!res.data?.card_id) throw err;
      st.card = CardKitCard.adopt(kit, res.data.card_id, { timeoutMs: this.cfg.processRequestTimeoutMs, sleep: this.sleep });
      st.level = 'update';
    }
    bounded(this.procs, id, st);
    return st;
  }

  private async editProcess(route: ReplyRoute, id: string, msg: RenderedMessage, final: boolean): Promise<void> {
    const p = LarkBotAdapter.progressFor(msg, final);
    const st = this.procs.get(id) ?? (await this.recover(route, id, msg, p));
    this.feedCot(st, p, final);
    const m = this.model(msg, p, st);
    if (st.level === 'stream') {
      try {
        await this.applyStream(st, m, final);
      } catch (err) {
        this.degrade(route, 'stream', err);
        st.level = 'update';
      }
    }
    if (st.level === 'update') await this.applyFull(id, st, m, final);
    else if (st.level === 'patch') await this.patchProcess(id, st, m);
    if (final) await this.sendOverflow(route, id, m);
  }

  /** The answer did not fit the card: the rest follows as plain cards, each within the message limit. */
  private async sendOverflow(route: ReplyRoute, id: string, m: ProcessModel, dedupKey = `${id}:more`): Promise<void> {
    if (!m.overflow.length) return;
    const pages = m.overflow.flatMap((page) => splitMarkdown(page, this.cfg.maxCardBytes - 2000));
    for (const [i, page] of pages.entries()) {
      await this.sendOne(route, cardMessage({ schema: '2.0', config: { width_mode: 'fill' }, body: { elements: [{ tag: 'markdown', content: page }] } }), uuidFor(this.account, dedupKey, i));
    }
  }

  private async applyStream(st: ProcState, m: ProcessModel, final: boolean): Promise<void> {
    const card = st.card!;
    if (final) {
      // Close streaming before the final layout replaces the card (no buttons, final header).
      await card.settings({ config: { streaming_mode: false, summary: { content: m.summary } } });
      await card.update(processCard(m));
      return;
    }
    for (const [i, key] of PANEL_ORDER.entries()) {
      const panel = m.panels.find((x) => x.key === key);
      if (!panel || st.panels.has(key)) continue;
      const before = PANEL_ORDER.slice(0, i).reverse().find((k) => st.panels.has(k));
      await card.createElements([panelElement(panel)], { type: 'insert_after', target: before ? EL.panel(before) : EL.answer });
      st.panels.add(key);
      st.sent.set(EL.panelBody(key), panel.body);
    }
    if (st.sent.get(EL.answer) !== m.answer) {
      await card.content(EL.answer, m.answer);
      st.sent.set(EL.answer, m.answer);
    }
    const want = m.actions.map((a) => a.id);
    for (const gone of st.actions.filter((a) => !want.includes(a))) {
      await card.deleteElement(actionElementId(gone));
      st.actions = st.actions.filter((a) => a !== gone);
    }
    for (const a of m.actions.filter((x) => !st.actions.includes(x.id))) {
      await card.createElements([actionElement(a)], st.sent.get(EL.footer)
        ? { type: 'insert_before', target: EL.footer }
        : { type: 'append' });
      st.actions.push(a.id);
    }
    const statusChanged = st.sent.get(EL.status) !== m.banner;
    if (!statusChanged && this.now() - st.lastAuxAt < this.cfg.streamAuxIntervalMs) return;
    st.lastAuxAt = this.now();
    if (statusChanged) {
      if (!st.sent.get(EL.status)) await card.createElements([statusElement(m)], { type: 'insert_before', target: EL.answer });
      else if (!m.banner) await card.deleteElement(EL.status);
      else await card.updateElement(EL.status, statusElement(m));
      st.sent.set(EL.status, m.banner);
    }
    for (const panel of m.panels) {
      if (st.sent.get(EL.panelBody(panel.key)) === panel.body) continue;
      await card.content(EL.panelBody(panel.key), panel.body);
      st.sent.set(EL.panelBody(panel.key), panel.body);
    }
    if (st.sent.get(EL.footer) !== m.footer) {
      if (!st.sent.get(EL.footer)) await card.createElements([footerElement(m)], { type: 'append' });
      else if (!m.footer) await card.deleteElement(EL.footer);
      else await card.updateElement(EL.footer, footerElement(m));
      st.sent.set(EL.footer, m.footer);
    }
  }

  private async applyFull(id: string, st: ProcState, m: ProcessModel, final: boolean): Promise<void> {
    const card = processCard(m);
    const json = JSON.stringify(card);
    if (json === st.lastCard && !final) return;
    try {
      await st.card!.update(card);
      st.lastCard = json;
    } catch (err) {
      // Last resort: a message patch (works for cards sent as JSON; the platform decides for CardKit ones).
      this.degrade(st.route, 'update', err);
      st.level = 'patch';
      try {
        await this.patchProcess(id, st, m);
      } catch {
        throw err;
      }
    }
  }

  private async patchProcess(id: string, st: ProcState, m: ProcessModel): Promise<void> {
    const json = JSON.stringify(fitProcessCard(m, this.cfg.maxCardBytes));
    if (json === st.lastCard) return;
    await this.api('message.patch', () => this.client.im.v1.message.patch({ data: { content: json }, path: { message_id: id } }));
    st.lastCard = json;
  }
}

/** The Lark id type of a user id, by its prefix: union_id `on_`, open_id `ou_`, else user_id. */
export function userIdType(id: string): 'union_id' | 'open_id' | 'user_id' {
  return id.startsWith('on_') ? 'union_id' : id.startsWith('ou_') ? 'open_id' : 'user_id';
}

/**
 * `ChannelContext.emit` answered: `accepted: false` without `permanent` is "not taken now",
 * a failure like a throw (IN-7). A permanent refusal is logged and confirmed (redelivery cannot help).
 */
function notTaken(ctx: ChannelContext, key: string, r: unknown): unknown {
  const res = r as EmitResult | undefined;
  if (!res || res.accepted !== false) return r;
  if (res.permanent) {
    ctx.log('error', `host refused ${key} for good: ${res.error ?? 'no reason given'}`);
    return r;
  }
  throw new Error(`host did not accept ${key}: ${res.error ?? 'no reason given'}`);
}
