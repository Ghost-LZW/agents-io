import { describe, expect, it } from 'vitest';
import type { ChannelAdapter, ChannelProfile } from '@agents-io/protocol';
import { ChannelProfiles, cleanProfile, type ProfileStore } from '../src/channel-profiles.js';

class MemStore implements ProfileStore {
  readonly m = new Map<string, string>();
  flag(n: string) {
    return this.m.get(n);
  }
  flagsWith(p: string) {
    return [...this.m].filter(([n]) => n.startsWith(p)).map(([name, value]) => ({ name, value }));
  }
  setFlag(n: string, v: string | undefined) {
    if (v === undefined) this.m.delete(n);
    else this.m.set(n, v);
  }
}

const adapter = (id: string, profile?: (account: string) => Promise<ChannelProfile | undefined>) => ({ id, ...(profile ? { profile } : {}) }) as unknown as ChannelAdapter;

describe('channel profiles (ChannelAdapter.profile, kept and refreshed)', () => {
  it('keeps the last answer, keeps it on a failure or an empty answer, and lists the accounts named', async () => {
    const store = new MemStore();
    const p = new ChannelProfiles({ store, log: () => {}, now: () => 7 });
    let next: ChannelProfile | undefined | Error = { displayName: ' Porygon ', avatarUrl: 'https://cdn.example/a.png', userId: 'ou_bot' };
    const a = adapter('lark-bot', async () => {
      if (next instanceof Error) throw next;
      return next;
    });
    expect(await p.refresh(a, 'porygon')).toBe(true);
    const want = { channel: 'lark-bot', account: 'porygon', at: 7, displayName: 'Porygon', avatarUrl: 'https://cdn.example/a.png', userId: 'ou_bot' };
    expect(p.get('lark-bot', 'porygon')).toEqual(want);
    next = new Error('token');
    expect(await p.refresh(a, 'porygon')).toBe(false);
    next = undefined;
    expect(await p.refresh(a, 'porygon')).toBe(true);
    expect(p.get('lark-bot', 'porygon')).toEqual(want);
    expect(p.list([{ channel: 'lark-bot', account: 'porygon' }, { channel: 'lark-bot' }, { channel: 'mail', account: 'x' }])).toEqual([want]);
    // Kept in the store: a new instance has it at once.
    expect(new ChannelProfiles({ store, log: () => {} }).get('lark-bot', 'porygon')).toEqual(want);
    expect(await p.refresh(adapter('mail'), 'x')).toBe(false);
  });

  it('keeps only what is safe to show: non-empty bounded strings, an http(s) avatar', () => {
    expect(cleanProfile({ displayName: '', avatarUrl: 'javascript:alert(1)', userId: 5 })).toBeUndefined();
    expect(cleanProfile({ displayName: 'Bot', avatarUrl: 'data:image/png;base64,xx' })).toEqual({ displayName: 'Bot' });
    expect(cleanProfile(null)).toBeUndefined();
  });

  it('follows a running channel: reads at once, again after a failure soon, and stops with its signal', async () => {
    const p = new ChannelProfiles({ store: new MemStore(), log: () => {}, intervalMs: 50 });
    let calls = 0;
    const a = adapter('bot', async () => {
      calls++;
      if (calls === 1) throw new Error('not connected yet');
      return { displayName: `Bot ${calls}` };
    });
    const ac = new AbortController();
    p.follow(a, 'default', ac.signal);
    for (let i = 0; i < 100 && !p.get('bot', 'default'); i++) await new Promise((r) => setTimeout(r, 10));
    expect(p.get('bot', 'default')?.displayName).toBe('Bot 2');
    for (let i = 0; i < 100 && calls < 3; i++) await new Promise((r) => setTimeout(r, 10));
    expect(calls).toBeGreaterThanOrEqual(3);
    ac.abort();
    const at = calls;
    await new Promise((r) => setTimeout(r, 150));
    expect(calls).toBe(at);
  });
});
