import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import type { ChannelContext, KernelContext } from '@agents-io/protocol';
import { MailboxAdapter, mailboxChannelModule, resolveMailbox } from '../src/channel.js';
import { createMailboxModule, mailboxModule } from '../src/feature.js';
import { MailboxListener } from '../src/http.js';
import { palIdOf, threadOf } from '../src/ids.js';
import { parseInvite, readLetter } from '../src/wire.js';
import { runCleanups, side, tmp, until } from './helpers.js';

/* Feature paths of the agent mailbox with no promise of their own (docs/design/agent-mailbox §14.3). */

afterEach(runCleanups);

describe('nothing to configure', () => {
  it('first use: idle until invite (or join) turns it on, writes its id once; a second call and a restart change nothing; enabled: false refuses', async () => {
    const db = new DatabaseSync(':memory:');
    const dir = tmp();
    const a = await side({}, { db, dir });
    expect(a.box.isOn()).toBe(false);
    expect(a.box.pals()).toMatchObject({ me: { on: false }, pals: [], requests: [] });
    expect(a.box.status()).toEqual({ on: false, pals: 0 });
    await expect(a.box.send({ to: ['bob'], kind: 'ask', subject: 's', body: 'b' })).rejects.toMatchObject({ code: 'off' });
    const first = await a.box.invite(false);
    expect(a.box.isOn()).toBe(true);
    const id = a.box.card().id;
    expect(id).toMatch(/^p_[a-z2-7]{16}$/);
    const code = new URL(first.link).hash;
    expect(new URL((await a.box.invite(false)).link).hash).toBe(code);
    await a.stop();
    const again = await side({}, { db, dir });
    expect(again.box.isOn()).toBe(true);
    expect(again.box.card().id).toBe(id);
    expect(new URL((await again.box.invite(false)).link).hash).toBe(code);
    expect(new URL((await again.box.invite(true)).link).hash).not.toBe(code);

    const off = await side({ enabled: false });
    await expect(off.box.invite(false)).rejects.toMatchObject({ code: 'off' });
    await expect(off.box.join(first.link)).rejects.toMatchObject({ code: 'off' });
    // A side that does not listen can join, not invite.
    const quiet = await side({ listen: false });
    await expect(quiet.box.invite(false)).rejects.toMatchObject({ code: 'not_listening' });
  });

  it('the entry: every key optional with its default; one entry per daemon; the module has no section and adds aio mail', () => {
    expect(resolveMailbox({ type: 'mailbox' })).toEqual({
      type: 'mailbox',
      enabled: true,
      listen: { host: '0.0.0.0', port: 7445 },
      defaultMode: 'draft',
      outbox: { days: 7, perPal: { events: 64, bytes: 4194304 }, total: { events: 512, bytes: 33554432 } },
      keepDays: 90,
    });
    expect(resolveMailbox({ type: 'mailbox', listen: false, publicUrl: 'https://mail.example/' })).toMatchObject({ listen: false, publicUrl: 'https://mail.example' });
    const fails: string[] = [];
    const ctx = { reservedIds: [], fail: (m: string): never => { fails.push(m); throw new Error(m); }, warn: () => undefined };
    const e = (index: number) => ({ index, entry: { type: 'mailbox' as const }, resolved: { ...resolveMailbox({ type: 'mailbox' }), account: 'me' } });
    mailboxChannelModule.validateAll!([e(0)], ctx);
    expect(() => mailboxChannelModule.validateAll!([e(0), e(2)], ctx)).toThrow('channels[2]: one mailbox entry per daemon (the first is channels[0])');
    expect(mailboxModule.config).toBeUndefined();
    expect(Object.keys(mailboxModule.cli!)).toEqual(['mail']);
    expect(mailboxChannelModule.tenantSafe).toBeUndefined();
  });
});

describe('a live change of the entry', () => {
  it('a new adapter for the same channel (console.liveChannels) gets the mailbox: its sends reach it, the old one refuses', async () => {
    const dir = join(tmp(), 'channels', 'mailbox.me');
    const settings = resolveMailbox({ type: 'mailbox', listen: false });
    let current = new MailboxAdapter('me', settings, dir, () => undefined);
    const kernel = {
      id: 'mailbox',
      db: new DatabaseSync(':memory:'),
      log: () => undefined,
      events: () => [],
      head: () => 0,
      owner: () => ({ principals: [] }),
      ownerRoute: () => null,
      sessions: { agentOf: () => undefined },
      stopping: () => false,
      channelFor: () => current,
    } as unknown as KernelContext;
    const run = (ad: MailboxAdapter) => {
      const ac = new AbortController();
      void ad.start({ account: 'me', config: undefined, signal: ac.signal, log: () => undefined, emit: async () => ({ accepted: true }) } as unknown as ChannelContext);
      return ac;
    };
    const first = current;
    const stopFirst = run(first);
    const m = await createMailboxModule().setup(kernel, undefined);
    await m.start!();
    const route = { channel: 'mailbox', account: 'me', conversationId: 'bob', replyToMessageId: `lt_${'a'.repeat(26)}` };
    const op = { operationId: 'op', as: 'session:x' };
    // Bound: the mailbox itself refuses a send to a letter it is not answering.
    await expect(first.send(route, { text: 'hi' }, op)).rejects.toThrow(/mailbox_send/);
    // The entry changes: the gateway stops the channel and starts a new adapter for it.
    stopFirst.abort();
    const second = new MailboxAdapter('me', resolveMailbox({ type: 'mailbox', listen: false, agent: 'helper' }), dir, () => undefined);
    current = second;
    const stopSecond = run(second);
    await until(async () => (await second.send(route, { text: 'hi' }, op).catch((e: Error) => e.message)).toString().includes('mailbox_send'));
    await expect(first.send(route, { text: 'hi' }, op)).rejects.toThrow(/not running/);
    await m.stop!();
    stopSecond.abort();
  });
});

describe('links, threads and letters', () => {
  it('parses invite links; refuses what is not one', () => {
    expect(parseInvite('http://alice-box.lan:7445/mailbox/v1/join#c=k3fzq2m7x4dvhab6k3fzq2m7x4&n=Alice')).toEqual({ base: 'http://alice-box.lan:7445', code: 'k3fzq2m7x4dvhab6k3fzq2m7x4', name: 'Alice' });
    expect(parseInvite(' https://mail.alice.example/prefix/mailbox/v1/join#c=abcdefghijklmnop ').base).toBe('https://mail.alice.example/prefix');
    for (const bad of ['nope', 'ftp://x/mailbox/v1/join#c=abcdefghijklmnop', 'http://x/other#c=abcdefghijklmnop', 'http://x/mailbox/v1/join', 'http://x/mailbox/v1/join#c=NOT-BASE32'])
      expect(() => parseInvite(bad)).toThrow();
  });

  it('thread slugs and pal ids', () => {
    expect(threadOf('When does 2.4 ship?')).toBe('when-does-2-4-ship');
    expect(threadOf('?!')).toMatch(/^t_[0-9a-f]{8}$/);
    const taken = new Set(['bob']);
    expect(palIdOf('Bob', (x) => taken.has(x))).toBe('bob-2');
    expect(palIdOf('Ålice Ü', () => false)).toBe('alice-u');
    expect(palIdOf('🙂', () => false)).toBe('pal');
  });

  it('a letter is read with limits: no from, unknown kinds a note, a reply needs inReplyTo, too old or too far ahead refused', () => {
    const now = Date.now();
    const base = { v: 1, id: `lt_${'a'.repeat(26)}`, thread: 't', kind: 'ask', inReplyTo: null, subject: 's', body: 'b', hop: 1, chain: 'c', sentAt: now };
    expect(readLetter({ ...base, from: 'carol' }, now)).not.toHaveProperty('from');
    expect(readLetter({ ...base, kind: 'telegram' }, now).kind).toBe('note');
    expect(() => readLetter({ ...base, kind: 'reply' }, now)).toThrow(/inReplyTo/);
    expect(() => readLetter({ ...base, body: 'x'.repeat(16 * 1024 + 1) }, now)).toThrow(expect.objectContaining({ status: 413 }));
    expect(() => readLetter({ ...base, sentAt: now - 8 * 86_400_000 }, now)).toThrow(expect.objectContaining({ code: 'stale' }));
    expect(() => readLetter({ ...base, sentAt: now + 2 * 86_400_000 }, now)).toThrow(expect.objectContaining({ code: 'stale' }));
    expect(() => readLetter({ ...base, thread: 'Bad Thread' }, now)).toThrow(/thread/);
  });

  it('MailboxListener.listen rethrows EADDRINUSE when span <= 0 instead of unreachable', async () => {
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    const port = (blocker.address() as AddressInfo).port;
    const listener = new MailboxListener({
      pair: async () => ({ status: 200, body: {} }),
      events: async () => ({ status: 200, body: {} }),
      poll: async () => ({ status: 200, body: {} }),
    });
    try {
      await expect(listener.listen('127.0.0.1', port, 0)).rejects.toMatchObject({ code: 'EADDRINUSE' });
    } finally {
      await listener.close();
      await new Promise<void>((r) => {
        blocker.close(() => r());
        blocker.closeAllConnections?.();
      });
    }
  }, 10_000);
});
