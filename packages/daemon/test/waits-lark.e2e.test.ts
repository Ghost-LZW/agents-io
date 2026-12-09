import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LarkBotAdapter } from '@agents-io/channel-lark-bot';
import { MemorySessionLog } from '@agents-io/session';
import { FakeHarness, type FakeTurnScript } from '@agents-io/testkit';
import type { HarnessInstance } from '@agents-io/kernel';
import { FakeLark, messageEvent } from '../../../channel/lark-bot/test/fake-lark.js';
import { Gateway, InstanceHarness, resolveConfig } from '../src/defaults.js';

/*
 * Waits, increment 2 (docs/design/waited-on §6.3, §6.4) through the real Lark adapter on a fake
 * Lark: /run in the owner's DM, the end line, /waits with its Stop button, the click back.
 */

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until<T>(get: () => T | undefined | false, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = get();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const script: FakeTurnScript = async (t) => {
  const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
  if (text.includes('hold')) await new Promise((_, reject) => t.signal.addEventListener('abort', () => reject(new Error('interrupted')), { once: true }));
  t.emit({ t: 'text.snapshot', text: `echo: ${text}`, final: true }, { audience: 'answer' });
};

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'aio-wl-'));
  mkdirSync(join(dir, 'work'));
  const base = resolveConfig(
    { dataDir: dir, policy: { owners: ['lark-bot:on_alice'] }, local: { principal: 'me' }, cwd: join(dir, 'work'), agents: { dev: { harness: 'claude-code', mode: 'task' }, chat: { harness: 'claude-code' } }, defaultAgent: 'chat' },
    { env: {}, baseDir: dir, cwd: dir },
  );
  const config = { ...base, socketPath: join(dir, 'run', 'aio.sock'), blobs: { ...base.blobs, dir: join(dir, 'blobs') } };
  const lark = new FakeLark();
  const adapter = new LarkBotAdapter({ appId: 'cli_x', appSecret: 's', domain: 'feishu', editMinIntervalMs: 0, streamTextIntervalMs: 0 }, { deps: lark.deps });
  const harness = new FakeHarness(script);
  const gw = await Gateway.start({ config, buildHarness: (i: HarnessInstance) => new InstanceHarness(i, harness), log: new MemorySessionLog(), channels: [{ adapter }], logger: () => {} });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => gw.stop());
  await until(() => lark.handlers.has('card.action.trigger'));
  return { lark, gw };
}

/** Everything the bot has shown (messages, their patches, cards), as one text to search. */
const shown = (lark: FakeLark) => [...lark.messages.flatMap((m) => [m.content, ...m.patches]), ...[...lark.cards.values()].map((c) => JSON.stringify(c.json))].join('\n').replace(/\\"/g, '"');

const actionIds = (lark: FakeLark) => [...new Set([...shown(lark).matchAll(/"actionId":"([^"]+)"/g)].map((m) => m[1]!))];

describe('waits on Lark (WN-7, WN-8 chat)', () => {
  it('/run in the owner\'s DM: the run\'s end is one line there; /waits shows a running run with a Stop button whose click stops the wait #WN-7 #WN-8', async () => {
    const { lark, gw } = await setup();
    await lark.fire('im.message.receive_v1', messageEvent({ id: 'om_run1', content: { text: '/run dev fix the flaky test' } }));
    const runId = (await until(() => /Started dev as run (r_[0-9a-f]+)/.exec(shown(lark)) ?? undefined))[1]!;
    await until(() => shown(lark).includes(`run:${runId} (dev) finished: completed. echo: fix the flaky test`));
    expect(gw.waits.dispatcher.list({ child: `run:${runId}` })).toEqual([expect.objectContaining({ waiter: { person: 'lark-bot:on_alice', route: expect.objectContaining({ channel: 'lark-bot', conversationId: 'oc_chat' }) }, state: 'done' })]);

    await lark.fire('im.message.receive_v1', messageEvent({ id: 'om_run2', content: { text: '/run dev hold on' } }));
    const held = (await until(() => [...shown(lark).matchAll(/Started dev as run (r_[0-9a-f]+)/g)].map((m) => m[1]!).find((id) => id !== runId)))!;
    await lark.fire('im.message.receive_v1', messageEvent({ id: 'om_waits', content: { text: '/waits' } }));
    const stop = await until(() => actionIds(lark).find((a) => a === `wait:wt_run_${held}:stop`));
    await lark.fire('card.action.trigger', {
      event_id: 'ev_stop',
      operator: { open_id: 'ou_alice', union_id: 'on_alice' },
      action: { tag: 'button', value: { actionId: stop } },
      context: { open_message_id: lark.messages.at(-1)!.id, open_chat_id: 'oc_chat' },
    });
    await until(() => gw.waits.dispatcher.registry.get(`wt_run_${held}`)?.state === 'stopped');
    await until(() => shown(lark).includes(`Stopped notices from run:${held}`));
  });
});
