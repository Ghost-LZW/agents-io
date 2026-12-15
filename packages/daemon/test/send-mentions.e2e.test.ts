import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LarkBotAdapter } from '@agents-io/channel-lark-bot';
import { FakeLark } from '../../../channel/lark-bot/test/fake-lark.js';
import { cli } from './cli-helpers.js';
import { daemon } from './helpers.js';

/** Use the real CLI, socket, outbox and adapter. Only the platform itself is in memory. */
async function setup() {
  const lark = new FakeLark();
  const config = { appId: 'cli_x', appSecret: 'test', botOpenId: 'ou_bot', editMinIntervalMs: 0, domain: 'feishu' as const };
  const adapter = new LarkBotAdapter(config, { deps: lark.deps });
  const w = await daemon({
    raw: { channels: [{ type: 'lark-bot', config }] },
    channelAdapter: (ch) => ch.type === 'lark-bot' ? adapter : undefined,
  });
  const route = { channel: 'lark-bot', account: 'default', conversationId: 'oc_demo' };
  async function send(op: string, args: string[], extra = {}) {
    const result = await cli(['send', '--socket', w.config.socketPath, '--operation-id', op, '--route', JSON.stringify({ ...route, ...extra }), ...args]);
    expect(result.code, result.err || result.out).toBe(0);
    return JSON.parse(result.out);
  }
  return { w, lark, send };
}

describe('aio send mentions through the host', () => {
  it('addresses a unique member in place, including in a Markdown thread reply, and deduplicates retries', async () => {
    const { lark, send } = await setup();
    const pages: string[] = [];
    lark.client.im.v1.chatMembers = { get: async ({ path, params }) => {
      pages.push(path.chat_id + '/' + (params.page_token ?? 'first'));
      return { code: 0, data: params.page_token
        ? { items: [{ name: '李明', member_id: 'ou_lee' }, { name: '王芳', member_id: 'ou_wang2' }] }
        : { items: [{ name: '王芳', member_id: 'ou_wang1' }], has_more: true, page_token: 'second' } };
    } };
    const args = ['--text', '**请** @李明，看看 @王芳 和 @未知 的记录。'];
    const route = { replyToMessageId: 'om_request', threadId: 'omt_source' };
    await send('m1', args, route);
    expect((await send('m1', args, route)).duplicate).toBe(true);
    expect(lark.messages).toHaveLength(1);
    expect(lark.messages[0]).toMatchObject({ msg_type: 'post', receive: { kind: 'reply', to: 'om_request', inThread: true } });
    expect(JSON.parse(lark.messages[0]!.content).zh_cn.content[0][0]).toEqual({ tag: 'md', text: '**请** <at user_id="ou_lee">李明</at>，看看 @王芳 和 @未知 的记录。' });
    expect(pages).toEqual(['oc_demo/first', 'oc_demo/second']);
  });

  it('binds explicit names and ids once and keeps native mentions when updating and finalizing', async () => {
    const { lark, send } = await setup();
    const args = ['--mention', 'ou_a=小姜', '--at', 'on_b', '--text', '请 @小姜 核对'];
    await send('m2', args);
    const m = lark.messages[0]!;
    expect(JSON.parse(m.content).text).toBe('<at user_id="on_b"></at> 请 <at user_id="ou_a">小姜</at> 核对');
    await send('m3', ['--update', '--provider-message-id', m.id, '--sequence', '1', '--text', '已请 @ou_c 确认']);
    await send('m4', ['--update', '--provider-message-id', m.id, '--sequence', '2', '--final', '--text', '谢谢 @on_d']);
    expect(m.updates.map((x) => JSON.parse(x.content).text)).toEqual(['已请 <at user_id="ou_c"></at> 确认', '谢谢 <at user_id="on_d"></at>']);
  });

  it('uses native card syntax in a JSON body without dropping actions or attachments', async () => {
    const { w, lark, send } = await setup();
    const file = join(w.dir, 'msg.json');
    writeFileSync(file, JSON.stringify({
      text: '反馈', mentions: [{ id: 'ou_lee', name: '李明', key: '@_user_1' }],
      sections: [{ kind: 'body', text: '请 @_user_1 看看' }],
      actions: [{ id: 'ok', label: '收到' }],
      attachments: [{ ref: 'lark-file:om_1/img_pic', mime: 'image/png' }],
    }));
    await send('m5', ['--file', file]);
    expect(lark.messages.map((m) => m.msg_type)).toEqual(['interactive', 'image']);
    const elements = JSON.parse(lark.messages[0]!.content).body.elements;
    expect(elements[0].content).toBe('请 <at id=ou_lee></at> 看看');
    expect(elements[1].tag).toBe('button');
  });

  it('leaves email, link labels, code and escaped mentions alone while binding direct IDs without a roster', async () => {
    const { lark, send } = await setup();
    let calls = 0;
    lark.client.im.v1.chatMembers = { get: async () => { calls++; return { code: 1 }; } };
    const literal = 'mail@all.com 邮箱@all.com @pkg/core \\@ou_email `@ou_code` [@ou_label](https://demo/@ou_path)\n```\n@ou_code\n```';
    await send('literal', ['--text', literal + '\n请＠ou_a，<at id=ou_b></at> 和 @所有人']);
    expect(calls).toBe(0);
    expect(JSON.parse(lark.messages[0]!.content).zh_cn.content[0][0].text).toEqual(
      literal + '\n请<at user_id="ou_a"></at>，<at user_id="ou_b"></at> 和 <at user_id="all"></at>');
  });

  it('only takes a reply placeholder from its own message and conversation', async () => {
    const { lark, send } = await setup();
    const parent = { message_id: 'om_quote', chat_id: 'oc_demo', mentions: [{ key: '@_user_1', id: 'ou_lee', name: '小李', id_type: 'open_id' }] };
    lark.foreign.set('om_quote', parent);
    const args = ['--text', '请 @_user_1 看，@_user_2'];
    await send('quote', args, { replyToMessageId: 'om_quote' });
    await send('other', args, { conversationId: 'oc_other', replyToMessageId: 'om_quote' });
    await send('standalone', args);
    expect(lark.messages.map((m) => JSON.parse(m.content).text)).toEqual([
      '请 <at user_id="ou_lee">小李</at> 看，@_user_2', args[1], args[1],
    ]);
    expect(lark.lookups.filter((s) => s === 'get:om_quote')).toHaveLength(2);
  });

  it('never guesses from a partial roster and still binds an explicit ID if access is missing', async () => {
    const { lark, send } = await setup();
    let calls = 0;
    lark.client.im.v1.chatMembers = { get: async () => {
      calls++;
      if (calls > 1) return { code: 99991672 };
      return { code: 0, data: { items: [{ name: '李明', member_id: 'ou_partial' }], has_more: true, page_token: 'more' } };
    } };
    await send('partial', ['--text', '@李明 和 @小明 请看 @ou_id']);
    expect(calls).toBe(2);
    expect(JSON.parse(lark.messages[0]!.content).text).toBe('@李明 和 @小明 请看 <at user_id="ou_id"></at>');
  });

  it('renders only visible native Markdown, including edits, keeping callback data and links intact', async () => {
    const { w, lark, send } = await setup();
    const file = join(w.dir, 'native.json');
    const button = { tag: 'button', behaviors: [{ type: 'callback', value: { content: '@ou_internal' } }] };
    writeFileSync(file, JSON.stringify({
      text: 'fallback', mentions: [{ id: { open_id: 'ou_a' }, name: '小姜' }],
      channelData: { schema: '2.0', body: { elements: [
        { tag: 'markdown', content: '请 @小姜 [@ou_link](https://demo/@ou_path)' }, button,
      ] } },
    }));
    await send('native', ['--file', file]);
    const msg = lark.messages[0]!;
    const card = JSON.parse(msg.content);
    expect(card.body.elements).toEqual([{ tag: 'markdown', content: '请 <at id=ou_a></at> [@ou_link](https://demo/@ou_path)' }, button]);
    expect(card).not.toHaveProperty('agents-io/mentions');
    await send('patch', ['--update', '--provider-message-id', msg.id, '--sequence', '1', '--file', file]);
    expect(JSON.parse(msg.patches[0]!)).toEqual(card);
  });

  it('keeps an indivisible at tag when a long message crosses the platform split point', async () => {
    const { lark, send } = await setup();
    const head = '文'.repeat(3994);
    await send('split', ['--text', head + '@ou_123 请查']);
    expect(lark.messages.map((m) => JSON.parse(m.content).text)).toEqual([head, '<at user_id="ou_123"></at> 请查']);
  });

  it('preserves the existing neutral envelope and keeps literal @ text on other channels', async () => {
    const { w, lark, send } = await setup();
    const file = join(w.dir, 'msg.json');
    writeFileSync(file, JSON.stringify({
      text: '@张三 看这里', channelData: { 'agents-io/mentions': { targets: [{ id: 'on_abc', name: '张三' }], text: '看这里' } },
    }));
    await send('m6', ['--file', file]);
    expect(JSON.parse(lark.messages[0]!.content).text).toEqual('<at user_id="on_abc">张三</at> 看这里');
    await send('m7', ['--text', '@李明 @ou_demo'], { channel: 'fake' });
    expect(w.chat.sent[0]?.msg).toEqual({ text: '@李明 @ou_demo', resolveMentions: true });
  });
});
