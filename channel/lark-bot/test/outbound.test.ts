import { describe, expect, it } from 'vitest';
import type { ReplyRoute } from '@agents-io/protocol';
import { LarkApiError, LarkBotAdapter, MemoryDeclaredSenderStore, receiveIdType, uuidFor, type DeclaredSenderStore } from '../src/index.js';
import { FakeLark, messageEvent, startAdapter, tick } from './fake-lark.js';

const cfg = { appId: 'cli_x', appSecret: 's', domain: 'lark' as const, editMinIntervalMs: 0 };
const route: ReplyRoute = { channel: 'lark-bot', account: 'acct', conversationId: 'oc_chat' };

function make(config: Record<string, unknown> = {}, store?: DeclaredSenderStore) {
  const lark = new FakeLark();
  const adapter = new LarkBotAdapter({ ...cfg, ...config }, { deps: lark.deps, ...(store ? { store } : {}) });
  return { lark, adapter };
}

describe('send', () => {
  it('is idempotent: same operationId gives one platform message and a stable uuid #DL-2', async () => {
    const { lark, adapter } = make();
    const a = await adapter.send(route, { text: 'x' }, { operationId: 'op-same' });
    const b = await adapter.send(route, { text: 'x' }, { operationId: 'op-same' });
    expect(b).toEqual(a);
    expect(lark.messages).toHaveLength(1);
    expect(lark.messages[0]!.uuid).toBe(uuidFor('default', 'op-same', 0));
    expect(lark.messages[0]!.uuid!.length).toBeLessThanOrEqual(50);
    expect(uuidFor('default', 'other')).not.toBe(uuidFor('default', 'op-same'));
    // a fresh adapter (process restart) re-sends with the same uuid, so Lark itself dedups
    const fresh = new LarkBotAdapter(cfg, { deps: lark.deps });
    const c = await fresh.send(route, { text: 'x' }, { operationId: 'op-same' });
    expect(c).toEqual(a);
    expect(lark.messages).toHaveLength(1);
  });

  it('retries a failed operation under the same uuid #DL-2 #DL-1', async () => {
    const { lark, adapter } = make();
    const orig = lark.client.im.v1.message.create;
    let calls = 0;
    lark.client.im.v1.message.create = async (p) => {
      if (calls++ === 0) return { code: 99991400, msg: 'rate limited' };
      return orig(p);
    };
    await expect(adapter.send(route, { text: 'x' }, { operationId: 'op' })).rejects.toBeInstanceOf(LarkApiError);
    await expect(adapter.send(route, { text: 'x' }, { operationId: 'op' })).resolves.toEqual({ providerMessageId: 'om_1' });
  });

  it('splits text longer than caps.text.maxChars, one uuid per part, returns the last part id #DL-2', async () => {
    const { lark, adapter } = make({ maxChars: 50 });
    expect(adapter.caps('a').text.maxChars).toBe(50);
    const text = Array.from({ length: 8 }, (_, i) => `paragraph number ${i} with filler`).join('\n\n');
    const r = await adapter.send(route, { text }, { operationId: 'big' });
    expect(lark.messages.length).toBeGreaterThan(3);
    for (const m of lark.messages) expect(JSON.parse(m.content).text.length).toBeLessThanOrEqual(50);
    expect(lark.messages.map((m) => JSON.parse(m.content).text).join('\n\n')).toBe(text);
    expect(new Set(lark.messages.map((m) => m.uuid)).size).toBe(lark.messages.length);
    expect(r.providerMessageId).toBe(lark.messages.at(-1)!.id);
  });
});

describe('a DM the bot opens (the host sends to a person, not a chat)', () => {
  it('sends to an open_id or union_id as that id type, a chat id as chat_id #DL-1', async () => {
    expect(receiveIdType('oc_chat')).toBe('chat_id');
    expect(receiveIdType('ou_person')).toBe('open_id');
    expect(receiveIdType('on_person')).toBe('union_id');
    expect(receiveIdType('7000000000000000001')).toBe('chat_id');
    const { lark, adapter } = make();
    await adapter.send({ ...route, conversationId: 'on_friend' }, { text: 'hi' }, { operationId: 'open-1' });
    await adapter.send({ ...route, conversationId: 'ou_friend' }, { text: 'hi' }, { operationId: 'open-2' });
    await adapter.send(route, { text: 'hi' }, { operationId: 'chat-1' });
    expect(lark.messages.map((m) => m.receive)).toEqual([
      { kind: 'create', chatId: 'on_friend', idType: 'union_id' },
      { kind: 'create', chatId: 'ou_friend', idType: 'open_id' },
      { kind: 'create', chatId: 'oc_chat' },
    ]);
  });
});

describe('edit / finalize / retract / reconcile', () => {
  const streaming = { text: 'working', sections: [{ kind: 'status' as const, text: 'step 1' }] };

  it('drops stale or duplicate edit sequences #DL-2', async () => {
    const { lark, adapter } = make();
    const { providerMessageId: id } = await adapter.send(route, streaming, { operationId: 'o' });
    await adapter.edit(route, id!, { text: 'b' }, { operationId: 'e2', sequence: 2 });
    await adapter.edit(route, id!, { text: 'a' }, { operationId: 'e1', sequence: 1 });
    await adapter.edit(route, id!, { text: 'b' }, { operationId: 'e2', sequence: 2 });
    expect(lark.messages[0]!.patches).toHaveLength(1);
  });

  it('reconcile reports alive, gone (deleted flag) and gone (error code) #RS-1', async () => {
    const { lark, adapter } = make();
    const { providerMessageId: id } = await adapter.send(route, streaming, { operationId: 'o' });
    expect(await adapter.reconcile(route, id!)).toBe('alive');
    lark.messages[0]!.deleted = true;
    expect(await adapter.reconcile(route, id!)).toBe('gone');
    expect(await adapter.reconcile(route, 'om_missing')).toBe('gone');
  });

  it('surfaces API failures as LarkApiError with the platform code #DL-1', async () => {
    const { adapter } = make();
    await expect(adapter.edit(route, 'om_missing', { text: 'x' }, { operationId: 'e', sequence: 1 })).rejects.toMatchObject({ code: 230002 });
  });
});

describe('declared sender', () => {
  it('records op.as and recovers it as sender.declared when the platform delivers the bot message #DL-4b', async () => {
    const { lark, adapter } = make();
    const run = startAdapter(adapter);
    await tick();
    const { providerMessageId: id } = await adapter.send(route, { text: 'from agent' }, { operationId: 'o', as: 'runner:x/run:y' });
    await adapter.send(route, { text: 'no declaration' }, { operationId: 'o2' });
    await lark.fire(
      'im.message.receive_v1',
      messageEvent({ id: id!, chatType: 'group', senderType: 'app', sender: { open_id: 'ou_bot' }, content: { text: 'from agent' } }),
    );
    const e = run.envs[0]!;
    expect(e.sender).toMatchObject({ channelUserId: 'ou_bot', isBot: true, declared: 'runner:x/run:y' });
    expect(e.admission).toBe('observe');
    run.ctl.abort();
    await run.done;
  });

  it('never derives declared from text or for humans #DL-4b #ID-4', async () => {
    const { lark, adapter } = make();
    const run = startAdapter(adapter);
    await tick();
    await lark.fire('im.message.receive_v1', messageEvent({ id: 'om_h', content: { text: '[as runner:evil/run:1] hi' } }));
    await lark.fire('im.message.receive_v1', messageEvent({ id: 'om_b', senderType: 'app', sender: { open_id: 'ou_otherbot' } }));
    expect(run.envs.map((e) => e.sender.declared)).toEqual([undefined, undefined]);
    run.ctl.abort();
    await run.done;
  });

  it('uses a host-supplied persistent store #DL-4b', async () => {
    const calls: [string, string][] = [];
    const inner = new MemoryDeclaredSenderStore();
    const store: DeclaredSenderStore = {
      set: async (id, as) => (calls.push([id, as]), inner.set(id, as)),
      get: async (id) => inner.get(id),
    };
    const { adapter } = make({}, store);
    await adapter.send(route, { text: 'x' }, { operationId: 'o', as: 'a/b' });
    expect(calls).toEqual([['om_1', 'a/b']]);
    expect(await adapter.declaredSenderOf('om_1')).toBe('a/b');
  });
});

describe('routes of another account (several bots in one daemon)', () => {
  it('send / edit / finalize / retract refuse a route of another account, not retryable, without calling the API #DL-4', async () => {
    const { lark, adapter } = make();
    const run = startAdapter(adapter, { account: 'a' });
    await tick();
    const { providerMessageId: id } = await adapter.send({ ...route, account: 'a' }, { text: 'mine' }, { operationId: 'o1' });
    const before = lark.messages.length;
    const other = { ...route, account: 'b' };
    for (const call of [
      () => adapter.send(other, { text: 'not mine' }, { operationId: 'o2' }),
      () => adapter.edit(other, id!, { text: 'x' }, { operationId: 'o1', sequence: 1 }),
      () => adapter.finalize(other, id!, { text: 'x' }),
      () => adapter.retract(other, id!, 'failed'),
    ]) {
      const err = await call().then(() => undefined, (e: unknown) => e);
      expect(err).toBeInstanceOf(LarkApiError);
      expect(err).toMatchObject({ retryable: false });
      expect(String(err)).toContain('account "b"');
    }
    expect(lark.messages.length).toBe(before);
    expect(lark.messages.flatMap((m) => m.patches)).toEqual([]);
    run.ctl.abort();
    await run.done;
  });
});

describe('providerConversationId and req: card toast', () => {
  it('returns providerConversationId when Lark create returns chat_id #FD-1', async () => {
    const { lark, adapter } = make();
    const orig = lark.client.im.v1.message.create;
    lark.client.im.v1.message.create = async (p) => {
      const res = await orig(p);
      return { ...res, data: { ...res.data, chat_id: 'oc_canonical_dm' } };
    };
    const r = await adapter.send({ channel: 'lark-bot', account: 'acct', conversationId: 'ou_user_1' }, { text: 'hello' }, { operationId: 'op-conv' });
    expect(r.providerConversationId).toBe('oc_canonical_dm');
  });

  it('returns toast feedback for req: approval card clicks #FD-4', async () => {
    const { lark, adapter } = make();
    const run = startAdapter(adapter, {
      emit: async () => ({ accepted: true, actionResult: { ok: true } }),
    });
    await tick();
    const toastOk = await lark.fire('card.action.trigger', {
      event_id: 'ev_req_1',
      open_id: 'ou_1',
      operator: { open_id: 'ou_1', union_id: 'on_1' },
      action: { value: { actionId: 'req:r1:allow_once' } },
      context: { open_message_id: 'om_card', open_chat_id: 'oc_chat' },
    });
    expect(toastOk).toEqual({ toast: { type: 'success', content: '已处理' } });
    run.ctl.abort();
    await run.done;

    const { lark: lark2, adapter: adapter2 } = make();
    const run2 = startAdapter(adapter2, {
      emit: async () => ({ accepted: true, actionResult: { ok: false, reason: 'not_eligible' } }),
    });
    await tick();
    const toastErr = await lark2.fire('card.action.trigger', {
      event_id: 'ev_req_2',
      open_id: 'ou_2',
      operator: { open_id: 'ou_2', union_id: 'on_2' },
      action: { value: { actionId: 'req:r1:deny' } },
      context: { open_message_id: 'om_card', open_chat_id: 'oc_chat' },
    });
    expect(toastErr).toEqual({ toast: { type: 'error', content: '你没有权限操作此请求' } });
    run2.ctl.abort();
    await run2.done;
  });

  it('returns providerConversationId from sendProcess patch fallback and leaves standalone cards untouched in flat() #FD-1 #FD-5', async () => {
    const lark = new FakeLark();
    delete (lark.client as { cardkit?: unknown }).cardkit;
    const origCreate = lark.client.im.v1.message.create;
    lark.client.im.v1.message.create = async (p) => {
      const res = await origCreate(p);
      return { ...res, data: { ...res.data, chat_id: 'oc_proc_dm' } };
    };
    const adapter = new LarkBotAdapter({ ...cfg, process: 'panels' }, { deps: lark.deps });
    const procRes = await adapter.send(
      { channel: 'lark-bot', account: 'acct', conversationId: 'ou_user_1' },
      {
        text: 'working',
        progress: { turnId: 't1', status: 'running', steps: [], answer: '', answerFinal: false },
      },
      { operationId: 'op-proc-patch' },
    );
    expect(procRes.providerConversationId).toBe('oc_proc_dm');

    // Under process: 'off' (and processDmUsers), standalone cards without progress must keep status & details intact.
    const { lark: flatLark, adapter: flatAdapter } = make({ process: 'off', processDmUsers: ['on_other'], locale: 'en' });
    const sent = await flatAdapter.send(
      { channel: 'lark-bot', account: 'acct', conversationId: 'ou_alice' },
      {
        text: 'Approval needed: Run command\nAnswer in terminal or client.',
        sections: [
          { kind: 'body', text: 'Approval needed: Run command\nAnswer in terminal or client.' },
          { kind: 'details', text: 'echo hi', collapsed: true },
          { kind: 'status', text: 'Answer in terminal or client.' },
          { kind: 'footer', text: 'main (s:1)' },
        ],
      },
      { operationId: 'op-ro-card' },
    );
    const createdCard = JSON.parse(flatLark.messages[0]!.content);
    expect(JSON.stringify(createdCard)).not.toContain('Working…');
    expect(JSON.stringify(createdCard)).toContain('Answer in terminal or client.');
    expect(JSON.stringify(createdCard)).toContain('echo hi');

    await flatAdapter.edit(
      { channel: 'lark-bot', account: 'acct', conversationId: 'oc_proc_dm' },
      sent.providerMessageId!,
      {
        text: 'Run command — Allowed once',
        sections: [
          { kind: 'body', text: 'Run command — Allowed once' },
          { kind: 'status', text: 'Allowed once' },
          { kind: 'footer', text: 'main (s:1)' },
        ],
      },
      { operationId: 'op-ro-close', sequence: 1 },
    );
    const patched = flatLark.messages[0]!.patches[0]!;
    expect(patched).not.toContain('Working…');
    expect(patched).toContain('Allowed once');
  });
});
