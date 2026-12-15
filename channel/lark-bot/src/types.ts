/** Narrow views of the Lark SDK, so tests (and hosts) can inject a client without network. */

export interface LarkMessageApi {
  create(payload: {
    data: { receive_id: string; msg_type: string; content: string; uuid?: string };
    params: { receive_id_type: 'chat_id' | 'open_id' | 'union_id' | 'user_id' | 'email' };
  }): Promise<LarkApiResponse<SentMessage>>;
  reply(payload: {
    data: { content: string; msg_type: string; reply_in_thread?: boolean; uuid?: string };
    path: { message_id: string };
  }): Promise<LarkApiResponse<SentMessage>>;
  /** Patch an interactive card (`PATCH /im/v1/messages/:id`). Cards only. */
  patch(payload: { data: { content: string }; path: { message_id: string } }): Promise<LarkApiResponse>;
  /** Replace a text/post message (`PUT /im/v1/messages/:id`). */
  update(payload: {
    data: { msg_type: string; content: string };
    path: { message_id: string };
  }): Promise<LarkApiResponse>;
  get(payload: {
    path: { message_id: string };
    /** `card_msg_content_type: 'user_card_content'` returns a card's real JSON (the default is an "upgrade your client" stub for CardKit cards). */
    params?: { user_id_type?: 'user_id' | 'union_id' | 'open_id'; card_msg_content_type?: string };
  }): Promise<LarkApiResponse<{ items?: LarkMessageItem[] }>>;
  /**
   * Chat or thread history (`GET /im/v1/messages`): needs im:message (or im:message:readonly),
   * and im:message.group_msg in groups. `start_time` / `end_time` are seconds and not supported
   * for threads; `page_size` is 1–50. Users come back as open_ids, bots as app_ids.
   * Optional so narrow test clients need not provide it (no history then).
   */
  list?(payload: {
    params: {
      container_id_type: 'chat' | 'thread';
      container_id: string;
      start_time?: string;
      end_time?: string;
      sort_type?: 'ByCreateTimeAsc' | 'ByCreateTimeDesc';
      page_size?: number;
      page_token?: string;
      card_msg_content_type?: string;
    };
  }): Promise<LarkApiResponse<{ has_more?: boolean; page_token?: string; items?: LarkMessageItem[] }>>;
}

/** What `message.create` / `message.reply` answer (fields the adapter reads): `thread_id` when the message is in a topic. */
export interface SentMessage {
  message_id?: string;
  thread_id?: string;
  chat_id?: string;
}

/** One item of `im.v1.message.get` (fields the adapter reads). */
export interface LarkMessageItem {
  message_id?: string;
  msg_type?: string;
  deleted?: boolean;
  upper_message_id?: string;
  root_id?: string;
  parent_id?: string;
  thread_id?: string;
  /** Unix ms, as a string. */
  create_time?: string;
  chat_id?: string;
  sender?: { id: string; id_type: string; sender_type: string };
  body?: { content: string };
  mentions?: { key: string; id: string; id_type: string; name: string }[];
}

/**
 * `im.v1.messageResource.get` as typed by `@larksuiteoapi/node-sdk` 1.74: `type` is
 * `image` (images) or `file` (files, audio, video). The response is a byte stream.
 */
export interface LarkMessageResourceApi {
  get(payload: {
    params: { type: string };
    path: { message_id: string; file_key: string };
  }): Promise<{ getReadableStream: () => NodeJS.ReadableStream & { destroy?(): void }; headers: any }>;
}

/** `contact.v3.user.get` (only what the adapter reads; needs contact:user.base:readonly). */
export interface LarkContactUserApi {
  get(payload: {
    path: { user_id: string };
    params?: { user_id_type?: 'user_id' | 'union_id' | 'open_id' };
  }): Promise<LarkApiResponse<{ user?: { name?: string; en_name?: string; nickname?: string; union_id?: string; open_id?: string } }>>;
}

export interface LarkApiResponse<T = unknown> {
  code?: number;
  msg?: string;
  data?: T;
}

/** `cardkit.v1` as typed by `@larksuiteoapi/node-sdk` 1.74 (only the methods the adapter calls). */
export interface LarkCardKitApi {
  card: {
    create(payload: { data: { type: string; data: string } }): Promise<LarkApiResponse<{ card_id?: string }>>;
    settings(payload: { data: { settings: string; uuid?: string; sequence: number }; path: { card_id: string } }): Promise<LarkApiResponse>;
    update(payload: {
      data: { card: { type: 'card_json'; data: string }; uuid?: string; sequence: number };
      path: { card_id: string };
    }): Promise<LarkApiResponse>;
    idConvert(payload: { data: { message_id: string } }): Promise<LarkApiResponse<{ card_id?: string }>>;
  };
  cardElement: {
    /** Streams a markdown/plain_text element's full text (typewriter while streaming_mode is on). */
    content(payload: {
      data: { uuid?: string; content: string; sequence: number };
      path: { card_id: string; element_id: string };
    }): Promise<LarkApiResponse>;
    /** Replaces one element. `element` is the element JSON, serialised. */
    update(payload: {
      data: { uuid?: string; element: string; sequence: number };
      path: { card_id: string; element_id: string };
    }): Promise<LarkApiResponse>;
    create(payload: {
      data: {
        type: 'insert_before' | 'insert_after' | 'append';
        target_element_id?: string;
        uuid?: string;
        sequence: number;
        /** JSON array of elements, serialised. */
        elements: string;
      };
      path: { card_id: string };
    }): Promise<LarkApiResponse>;
    delete(payload: { data: { uuid?: string; sequence: number }; path: { card_id: string; element_id: string } }): Promise<LarkApiResponse>;
  };
}

/** Upload result: the SDK 1.74 returns the key unwrapped (`{ file_key }`); the raw API wraps it in `data`. */
export type LarkUploadResponse<K extends string> = ({ [k in K]?: string } & { code?: number; msg?: string; data?: { [k in K]?: string } }) | null;

/** `im.v1.file.create` (multipart; at most 30 MB, not empty). */
export interface LarkFileApi {
  create(payload: {
    data: { file_type: 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream'; file_name: string; duration?: number; file: Buffer };
  }): Promise<LarkUploadResponse<'file_key'>>;
}

/** `im.v1.image.create` (multipart; at most 10 MB; `message` images can be sent in chats). */
export interface LarkImageApi {
  create(payload: { data: { image_type: 'message' | 'avatar'; image: Buffer } }): Promise<LarkUploadResponse<'image_key'>>;
}

/** `im.v1.messageReaction`: reactions the bot puts on messages (acknowledgements). */
export interface LarkReactionApi {
  create(payload: { path: { message_id: string }; data: { reaction_type: { emoji_type: string } } }): Promise<LarkApiResponse<{ reaction_id?: string }>>;
  delete(payload: { path: { message_id: string; reaction_id: string } }): Promise<LarkApiResponse<unknown>>;
}

/** im.v1.chatMembers.get: one page of human members, in this bot's open_id namespace. */
export interface LarkChatMembersApi {
  get(payload: {
    path: { chat_id: string };
    params: { member_id_type: 'open_id'; page_size: number; page_token?: string };
  }): Promise<LarkApiResponse<{ items?: { member_id?: string; name?: string }[]; has_more?: boolean; page_token?: string }>>;
}

export interface LarkClientLike {
  /**
   * `messageResource` is optional so narrow test clients need not provide it (media then keep `lark-file:` refs).
   * `file` / `image` upload host blobs for outbound attachments; absent → such attachments fail to send.
   */
  im: { v1: { message: LarkMessageApi; chatMembers?: LarkChatMembersApi; messageResource?: LarkMessageResourceApi; file?: LarkFileApi; image?: LarkImageApi; messageReaction?: LarkReactionApi } };
  /** Contact lookups for sender names; absent → names stay unset. */
  contact?: { v3: { user: LarkContactUserApi } };
  /** CardKit. Absent on a client that predates it: process cards then use message patch. */
  cardkit?: { v1: LarkCardKitApi };
  /**
   * Raw OpenAPI call (bot info, the `message_cot` thinking bubble, which the SDK has no
   * method for). Resolves to the response body; rejects on HTTP errors.
   */
  request(opts: { method: string; url: string; data?: unknown; params?: unknown; timeout?: number }): Promise<unknown>;
}

export interface LarkWsLike {
  /** Resolves once the first connection attempt is made; the SDK reconnects on its own afterwards. */
  start(params: { eventDispatcher: LarkDispatcherLike }): Promise<void>;
  close(params?: { force?: boolean }): void;
  /** Present on the SDK's WSClient; used by the setup probe to confirm a live connection. */
}

export type LarkEventHandler = (data: any) => unknown;

export interface LarkDispatcherLike {
  register(handles: Record<string, LarkEventHandler>): unknown;
}

export interface LarkConnectionParams {
  appId: string;
  appSecret: string;
  domain: 'feishu' | 'lark';
  encryptKey?: string;
  verificationToken?: string;
}

/** Everything that touches the network goes through here; tests replace it. */
export interface LarkDeps {
  createClient(p: LarkConnectionParams): LarkClientLike;
  createWs(p: LarkConnectionParams): LarkWsLike;
  createDispatcher(p: LarkConnectionParams): LarkDispatcherLike;
}

/** Flattened `im.message.receive_v1` payload as delivered by `EventDispatcher` (header + event merged). */
export interface RawMessageEvent {
  event_id?: string;
  create_time?: string;
  sender?: { sender_id?: { union_id?: string; user_id?: string; open_id?: string }; sender_type?: string; tenant_key?: string };
  message: {
    message_id: string;
    root_id?: string;
    parent_id?: string;
    create_time?: string;
    chat_id: string;
    thread_id?: string;
    chat_type: string;
    message_type: string;
    content: string;
    mentions?: { key: string; id?: { union_id?: string; user_id?: string; open_id?: string }; name?: string }[];
  };
}

/**
 * Flattened `im.message.reaction.created_v1` / `deleted_v1` payload (header + event merged, the
 * event's fields last). Neither event names the chat. `app_id` is unreliable as a sender: on a
 * person's reaction the event has none, so the header's (this app's own id) shows through.
 */
export interface RawReactionEvent {
  event_id?: string;
  event_type?: string;
  message_id?: string;
  reaction_type?: { emoji_type?: string };
  /** `user` (then `user_id` is set) or `app` (then the event's `app_id`). */
  operator_type?: string;
  user_id?: { union_id?: string; user_id?: string; open_id?: string };
  app_id?: string;
  /** Unix ms, as a string. */
  action_time?: string;
}

/** Flattened `card.action.trigger` payload. */
export interface RawCardActionEvent {
  event_id?: string;
  token?: string;
  operator?: { open_id?: string; user_id?: string; union_id?: string; name?: string };
  action?: { value?: unknown; tag?: string; name?: string; option?: string; options?: string[]; form_value?: unknown };
  context?: { open_message_id?: string; open_chat_id?: string };
}
