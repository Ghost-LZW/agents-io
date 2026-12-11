import { describe, expect, it } from 'vitest';
import { LarkBotAdapter } from '../src/index.js';
import { FakeLark } from './fake-lark.js';

const cfg = { appId: 'cli_x', appSecret: 's', domain: 'feishu' as const };

describe('profile', () => {
  it('reads the app name, avatar and open_id from /bot/v3/info', async () => {
    const lark = new FakeLark();
    const adapter = new LarkBotAdapter(cfg, { deps: lark.deps });
    expect(await adapter.profile('default')).toEqual({ displayName: 'Porygon', avatarUrl: 'https://cdn.example/avatar/porygon.png', userId: 'ou_bot' });
    lark.botName = 'Porygon2';
    lark.botAvatar = undefined;
    expect(await adapter.profile('default')).toEqual({ displayName: 'Porygon2', userId: 'ou_bot' });
  });

  it('rejects when Lark answers an error, so the host keeps what it had', async () => {
    const lark = new FakeLark();
    lark.client.request = async () => ({ code: 99991663, msg: 'token invalid' });
    const adapter = new LarkBotAdapter(cfg, { deps: lark.deps });
    await expect(adapter.profile('default')).rejects.toThrow(/99991663/);
  });
});
