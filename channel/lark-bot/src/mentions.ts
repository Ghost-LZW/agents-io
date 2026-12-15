import type { RenderedMessage, ReplyRoute } from '@agents-io/protocol';
import type { LarkClientLike } from './types.js';
import { MENTIONS_KEY, isLarkCard, neutral, type MentionsData } from './render.js';

type Person = MentionsData['targets'][number];
type Names = Map<string, Person | null>;

function remember(names: Names, name: string, person: Person) {
  const old = names.get(name);
  names.set(name, old === undefined || old?.id === person.id ? person : null);
}

/** A partial list cannot establish uniqueness. Read the next page even if the first match looked good. */
async function members(client: LarkClientLike, chatId: string): Promise<Names> {
  const api = client.im.v1.chatMembers;
  if (!api) throw new Error('members unavailable');
  const names: Names = new Map();
  const seen = new Set<string>();
  let token: string | undefined;
  for (;;) {
    const { code, data } = await api.get({
      path: { chat_id: chatId },
      params: { member_id_type: 'open_id', page_size: 100, ...(token ? { page_token: token } : {}) },
    });
    if (code || !data) throw new Error('members unavailable');
    for (const user of data.items ?? []) {
      if (user.member_id && user.name) remember(names, user.name, { id: user.member_id, name: user.name });
    }
    if (!data.has_more) return names;
    if (!data.page_token || seen.has(data.page_token)) throw new Error('incomplete member list');
    token = data.page_token;
    seen.add(token);
  }
}

/** Placeholders in a reply are local to that one message, never to the entire chat. */
async function original(client: LarkClientLike, route: ReplyRoute): Promise<Names> {
  const names: Names = new Map();
  if (!route.replyToMessageId) return names;
  const { code, data } = await client.im.v1.message.get({
    path: { message_id: route.replyToMessageId }, params: { user_id_type: 'open_id' },
  });
  const item = data?.items?.find((it) => it.message_id === route.replyToMessageId);
  if (code || !item || item.deleted || (item.chat_id && item.chat_id !== route.conversationId)) return names;
  for (const m of item.mentions ?? []) {
    if (m.id && m.key) remember(names, m.key.replace(/^@/, ''), { id: m.id, name: m.name });
  }
  return names;
}

// Protect literal spans before interpreting an @. Tags in ordinary messages and post.md use
// user_id, while the same reference in a card's markdown element uses id.
const TOKEN = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|(`+)[^\n]*?\1|\[[^\]\n]*\]\([^\n)]*\)|https?:\/\/\S+|[\p{L}\p{N}_.%+-]{1,64}@[\w.-]+\.[a-z]{2,}\b|<at\s+(?:user_id|open_id|union_id|id)\s*=\s*["']?([a-z0-9_.-]+)["']?\s*(?:\/>|>([^<>]*)<\/at>)|(?<![\w@.\\/+%?=&#`-])[@＠](?=[\p{L}\p{N}\p{Extended_Pictographic}_])/giu;
const DIRECT = /^(?:lark-bot:)?((?:ou|on)_[\w-]+|all|所有人|全体成员)(?![\p{L}\p{N}_/-])/u;
const PLACEHOLDER = /^_user_\d+(?![\p{L}\p{N}_])/u;
const ID = /^[a-zA-Z0-9_.-]+$/;

function find(names: Names, rest: string): [string, Person | null] | undefined {
  if (!names.size) return;
  for (let n = Math.min(256, rest.length); n > 0; n--) {
    const key = rest.slice(0, n);
    if (names.has(key) && !/^[\p{L}\p{N}\p{M}_/-]/u.test(rest.slice(n))) return [key, names.get(key)!];
  }
}

function tag(person: Person, card: boolean, openId: (id: string) => string | undefined): string {
  const id = openId(person.id) ?? person.id;
  if (!ID.test(id)) return '@' + (person.name || person.id).replace(/[<>]/g, '');
  if (card) return '<at id=' + id + '></at>';
  const label = id === 'all' ? '' : (person.name ?? '').replace(/[<>]/g, '');
  return '<at user_id="' + id + '">' + label + '</at>';
}

/** Only aio send opts into name matching. Automatic replies, code and pasted addresses stay literal. */
export async function inlineMentions(
  input: RenderedMessage, route: ReplyRoute, client: LarkClientLike, card: boolean,
  openId: (id: string) => string | undefined, warn: (message: string) => void,
): Promise<RenderedMessage> {
  if (!input.resolveMentions) return input;
  const m = neutral<MentionsData>(input, MENTIONS_KEY) ?? { text: input.text, targets: [] };
  if (typeof m.text !== 'string' || !Array.isArray(m.targets)) return input;
  const targets = m.targets.filter((t) => typeof t?.id === 'string' && t.id && (t.name == null || typeof t.name === 'string') && (t.key == null || typeof t.key === 'string'));
  const explicit: Names = new Map();
  for (const p of targets) {
    for (const name of [p.id, p.name, p.key?.replace(/^@/, '')]) if (name) remember(explicit, name, p);
  }
  const used = new Set<string>();
  let group: Promise<Names> | undefined;
  let reply: Promise<Names> | undefined;
  const unavailable = () => {
    warn('Lark could not resolve inline mentions. Kept the original text. Use --mention with a member ID.');
    return new Map<string, Person | null>();
  };
  async function render(text: string) {
    let out = '';
    let next = 0;
    for (const match of text.matchAll(TOKEN)) {
      const at = match.index;
      if (at < next) continue;
      const [raw, , nativeId, label] = match;
      let person: Person | undefined;
      let end = at + raw.length;
      if (nativeId) {
        person = { id: nativeId, name: label };
      } else if (raw === '@' || raw === '＠') {
        const rest = text.slice(end);
        const direct = DIRECT.exec(rest);
        const key = PLACEHOLDER.exec(rest)?.[0];
        let hit = find(explicit, rest);
        if (!hit && direct) {
          const id = direct[1]!;
          hit = [direct[0], { id: id === '所有人' || id === '全体成员' ? 'all' : id }];
        } else if (!hit && key) {
          reply ??= original(client, route).catch(unavailable);
          hit = [key, (await reply).get(key) ?? null];
        } else if (!hit && route.conversationId.startsWith('oc_') && !/^[\w.-]+\//.test(rest)) {
          group ??= members(client, route.conversationId).catch(unavailable);
          hit = find(await group, rest);
        }
        if (!hit?.[1]) continue;
        person = hit[1];
        end += hit[0].length;
      }
      if (!person) continue;
      used.add(person.id);
      out += text.slice(next, at) + tag(person, card, openId);
      next = end;
    }
    return out + text.slice(next);
  }
  const prefix = () => {
    const tags: string[] = [];
    for (const t of targets) {
      if (used.has(t.id)) continue;
      tags.push(tag(t, card, openId));
      used.add(t.id);
    }
    return tags;
  };
  const { [MENTIONS_KEY]: _, ...channelData } = (input.channelData ?? {}) as Record<string, unknown>;
  if (isLarkCard(channelData)) {
    // Walk only visible Markdown. Template variables, callbacks, URLs and input placeholders are opaque.
    const native = structuredClone(channelData);
    const elements = (native.body as { elements?: unknown[] } | undefined)?.elements ?? native.elements;
    if (Array.isArray(elements)) {
      const stack: unknown[] = [...elements];
      while (stack.length) {
        const item = stack.pop() as Record<string, unknown> | undefined;
        if (!item || typeof item !== 'object') continue;
        if ((item.tag === 'markdown' || item.tag === 'lark_md') && typeof item.content === 'string') item.content = await render(item.content);
        for (const list of [item.elements, item.columns, item.fields]) if (Array.isArray(list)) stack.push(...list);
        if (item.tag === 'div' || item.tag === 'note' || item.is_short !== undefined) stack.push(item.text);
      }
      const extra = prefix().join(' ');
      if (extra) elements.unshift({ tag: 'markdown', content: extra });
    }
    return { ...input, channelData: native };
  }

  const sections = card ? input.sections?.map((s) => ({ ...s })) : undefined;
  const body = sections?.find((s) => s.kind === 'body');
  let text = body ? input.text : await render(m.text);
  for (const s of sections ?? []) s.text = await render(s.text);
  const extra = prefix();
  if (extra.length) {
    if (body) body.text = [...extra, body.text].filter(Boolean).join(' ');
    else text = [...extra, text].filter(Boolean).join(' ');
  }
  return { ...input, text, ...(sections && { sections }), channelData };
}
