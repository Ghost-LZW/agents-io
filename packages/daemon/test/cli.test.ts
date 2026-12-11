import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { FakeTurnScript } from '@agents-io/testkit';
import { exitCodeFor, main } from '../src/cli.js';
import { CommandError, ConfigError, configTable, DaemonUnavailable, LocalClient, TokenError, tokenPath } from '@agents-io/kernel';
import { resolveConfig } from '../src/defaults.js';
import { cli } from './cli-helpers.js';
import { daemon, tmp, until } from './helpers.js';

const ctx = (dir: string) => ({ env: {}, baseDir: dir, cwd: dir });

describe('config: agents and bindings', () => {
  it('rejects: unknown harness, unknown / task targets, a task default, a missing instructions file, identity conflicts, bad digests #RT-1', () => {
    const d = '/tmp';
    const bad = (raw: unknown, re: RegExp) => expect(() => resolveConfig(raw, ctx(d))).toThrow(re);
    bad({ agents: { a: { harness: 'nope' } } }, /agents\.a\.harness: unknown harness instance/);
    bad({ agents: { a: { harness: 'claude-code', mode: 'task' } }, bindings: [{ id: 'x', match: {}, on: 'dispatch', agent: 'a' }] }, /task agent/);
    bad({ agents: { a: { harness: 'claude-code' } }, bindings: [{ id: 'x', match: {}, on: 'context', agent: 'ghost' }] }, /unknown agent "ghost"/);
    bad({ agents: { a: { harness: 'claude-code', mode: 'task' } }, defaultAgent: 'a' }, /defaultAgent "a" is a task agent/);
    bad({ agents: { a: { harness: 'claude-code', instructionsFile: 'missing.md' } } }, /instructionsFile: cannot read/);
    bad(
      { identities: [{ channel: 'c', channelUserId: 'u', principal: 'p1', labels: [] }, { channel: 'c', channelUserId: 'u', principal: 'p2', labels: [] }] },
      /mapped twice/,
    );
    bad({ bindings: [{ id: 'x', match: {}, on: 'digest' }] }, /digest needs digest.everyMs/);
    bad({ agents: { a: { harness: 'claude-code', bogus: 1 } } }, /invalid config/);
    bad({ defaultAgent: 'x' }, /`defaultAgent` needs `agents`/);
  });

  it('a callout onFailure that targets a task agent is rejected too; host rules need no agent #RT-1', () => {
    expect(() =>
      resolveConfig({ agents: { t: { harness: 'claude-code', mode: 'task' } }, bindings: [{ id: 'x', match: {}, on: 'host', agent: 't', callout: { onFailure: 'dispatch' } }] }, ctx('/tmp')),
    ).toThrow(/task agent/);
    const c = resolveConfig({ agents: { t: { harness: 'claude-code', mode: 'task' } }, bindings: [{ id: 'x', match: { actionPrefix: 'xwo:' }, on: 'host' }] }, ctx('/tmp'));
    expect(c.defaultAgent).toBeUndefined();
    expect(configTable(c)!.bindings).toHaveLength(1);
  });
});

describe('cli arguments', () => {
  it('maps errors to exit codes #RN-1', () => {
    expect(exitCodeFor(new ConfigError('x'))).toBe(2);
    expect(exitCodeFor(new DaemonUnavailable('x'))).toBe(69);
    expect(exitCodeFor(new TokenError('x'))).toBe(69);
    expect(exitCodeFor(new CommandError('unauthorized', 'x'))).toBe(77);
    expect(exitCodeFor(new CommandError('not_task_agent', 'x'))).toBe(2);
    expect(exitCodeFor(new CommandError('internal', 'x'))).toBe(1);
  });

  it('a daemon that is not running is a clear error (exit 69) #RN-1', async () => {
    const dir = tmp();
    const err = await main(['explain', 'in_x', '--socket', join(dir, 'aio.sock')]).catch((e: Error) => e);
    expect(err).toBeInstanceOf(TokenError);
    expect((err as Error).message).toMatch(/is `aio serve` running/);
    expect(exitCodeFor(err)).toBe(69);
    writeFileSync(tokenPath(join(dir, 'aio.sock')), 'tok', { mode: 0o600 });
    const err2 = await main(['explain', 'in_x', '--socket', join(dir, 'aio.sock')]).catch((e: Error) => e);
    expect(err2).toBeInstanceOf(DaemonUnavailable);
  });
});

const echo: FakeTurnScript = async (t) => {
  const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
  if (text.includes('fail')) throw new Error('boom');
  t.emit({ t: 'item.started', item: { itemId: 'i', type: 'command', title: 'ls -la', status: 'running' } });
  t.emit({ t: 'text.snapshot', text: `echo: ${text}`, final: true }, { audience: 'answer' });
};

describe('cli against a daemon', () => {
  it('aio run blocks until run.ended, prints the answer, streams progress to stderr, exits with the run exit code #RN-1', async () => {
    const w = await daemon({ raw: { agents: { exec: { harness: 'claude-code', mode: 'task' }, chat: { harness: 'claude-code' } } }, script: echo });
    const s = ['--socket', w.config.socketPath];
    const ok = await cli(['run', ...s, '--agent', 'exec', '--run-id', 'cli-1', '--cwd', w.dir, '--', 'reply', 'pong']);
    expect(ok.code).toBe(0);
    expect(ok.out).toBe('echo: reply pong\n');
    expect(ok.err).toMatch(/▸ started \(claude-code, default model, restricted\)/);
    expect(ok.err).toMatch(/· command: ls -la/);
    expect(ok.err).toMatch(/run cli-1 completed \(exit 0\)/);
    expect((await cli(['run', ...s, '--agent', 'exec', '--run-id', 'cli-2', '--', 'please fail'])).code).toBe(1);
    // Rerunning an id reports the first outcome.
    expect((await cli(['run', ...s, '--agent', 'exec', '--run-id', 'cli-1', '-q', '--', 'x'])).code).toBe(0);
    await expect(main(['run', ...s, '--agent', 'chat', '--', 'x'])).rejects.toMatchObject({ code: 'not_task_agent' });
  });

  it('aio backend key prints the key once; list shows the key id, never the key; rotate, revoke and forget; an unknown backend exits 2 #PB-3', async () => {
    const w = await daemon({ raw: { backends: { alpha: {}, beta: {} }, bindings: [{ id: 'to-alpha', match: { channel: 'fake', keywords: ['alpha'] }, on: 'host', to: 'alpha' }] } });
    const s = ['--socket', w.config.socketPath];
    const key = await cli(['backend', 'key', 'alpha', ...s]);
    expect(key.code).toBe(0);
    // stdout: the key alone on one line. The explanation is on stderr and does not repeat it.
    expect(key.out).toMatch(/^aiob_[\w-]{43}\n$/);
    const k1 = key.out.trim();
    const id1 = w.gw.backends.verify(k1)!.keyId;
    expect(w.gw.backends.verify(k1)).toEqual({ id: 'alpha', keyId: id1, access: 'readwrite' });
    expect(key.err).toContain(`key id ${id1}`);
    expect(key.err).not.toContain(k1);
    // A second `key` is refused (exit 2) and prints no key.
    const twice = await main(['backend', 'key', 'alpha', ...s]).catch((e: Error) => e);
    expect(twice).toMatchObject({ code: 'key_exists' });
    expect(exitCodeFor(twice)).toBe(2);
    expect(exitCodeFor(new CommandError('unknown_backend', 'x'))).toBe(2);

    const list = await cli(['backend', 'list', ...s]);
    expect(list.code).toBe(0);
    expect((JSON.parse(list.out) as { backends: { id: string; key?: { id: string } }[] }).backends.map((b) => [b.id, b.key?.id])).toEqual([['alpha', id1], ['beta', undefined]]);
    expect(list.out + list.err).not.toContain(k1);

    const rot = await cli(['backend', 'rotate', 'alpha', ...s]);
    expect(rot.out).toMatch(/^aiob_[\w-]{43}\n$/);
    const k2 = rot.out.trim();
    expect(k2).not.toBe(k1);
    expect(rot.err).not.toContain(k2);
    expect(w.gw.backends.verify(k1)).toBeUndefined();
    expect(w.gw.backends.verify(k2)).toMatchObject({ id: 'alpha' });

    await w.chat.inject({ id: 'm1', sender: { channelUserId: 'alice', evidence: 'platform_signed' }, text: 'for alpha' });
    await until(() => w.gw.hostQueue.head() === 1);
    const forget = await cli(['backend', 'forget', 'alpha', ...s]);
    expect(forget).toMatchObject({ code: 0, out: '' });
    expect(forget.err).toMatch(/backend alpha forgotten: 1 queue item\(s\) and 1 conversation grant\(s\) removed/);
    expect(w.gw.hostQueue.pending(0, 'alpha').count).toBe(0);
    expect(w.gw.backends.verify(k2)).toMatchObject({ id: 'alpha' }); // forget keeps the key

    const rev = await cli(['backend', 'revoke', 'alpha', ...s]);
    expect(rev).toMatchObject({ code: 0, out: '' });
    expect(w.gw.backends.verify(k2)).toBeUndefined();
    expect(w.gw.backends.list()).toEqual([]);

    for (const sub of ['key', 'rotate', 'revoke']) {
      const e = await main(['backend', sub, 'gamma', ...s]).catch((x: Error) => x);
      expect(e).toMatchObject({ code: 'unknown_backend' });
      expect(exitCodeFor(e)).toBe(2);
    }
    // Usage errors never reach the daemon.
    for (const argv of [['backend'], ['backend', 'key'], ['backend', 'list', 'alpha'], ['backend', 'show', 'alpha'], ['backend', 'key', 'alpha', 'beta']]) {
      await expect(main([...argv, ...s])).rejects.toBeInstanceOf(ConfigError);
    }
  });

  it('aio backend key --read prints a read key once; rotate --read and revoke --read act on the read key and leave the read-write key; list shows both levels, never a key; --read with list or forget is a usage error; a daemon that does not advertise backends.access is refused before any key is touched #PB-3 #PB-7', async () => {
    const w = await daemon({ raw: { backends: { alpha: {}, beta: {} } } });
    const s = ['--socket', w.config.socketPath];
    const kw = (await cli(['backend', 'key', 'alpha', ...s])).out.trim();
    const key = await cli(['backend', 'key', 'alpha', '--read', ...s]);
    expect(key.code).toBe(0);
    // stdout: the read key alone on one line; stderr says what it is and does not repeat it.
    expect(key.out).toMatch(/^aiobr_[\w-]{43}\n$/);
    const k1 = key.out.trim();
    const id1 = w.gw.backends.verify(k1)!.keyId;
    expect(w.gw.backends.verify(k1)).toEqual({ id: 'alpha', keyId: id1, access: 'read' });
    expect(key.err).toContain(`read key of backend alpha (key id ${id1})`);
    expect(key.err).toMatch(/only observes/);
    expect(key.err).not.toContain(k1);
    const rwId = w.gw.backends.verify(kw)!.keyId;
    // A second read key is refused; the flag may come before the id too.
    const twice = await main(['backend', 'key', '--read', 'alpha', ...s]).catch((e: Error) => e);
    expect(twice).toMatchObject({ code: 'key_exists' });
    expect(exitCodeFor(twice)).toBe(2);

    // list: both levels by key id, never a key.
    const list = await cli(['backend', 'list', ...s]);
    expect((JSON.parse(list.out) as { backends: { id: string; key?: { id: string }; read?: { key: { id: string }; connections: number } }[] }).backends.map((b) => [b.id, b.key?.id, b.read?.key.id, b.read?.connections])).toEqual([['alpha', rwId, id1, 0], ['beta', undefined, undefined, undefined]]);
    for (const k of [k1, kw]) expect(list.out + list.err).not.toContain(k);

    // rotate --read: a new read key; the read-write key is the one it was.
    const rot = await cli(['backend', 'rotate', 'alpha', '--read', ...s]);
    expect(rot.out).toMatch(/^aiobr_[\w-]{43}\n$/);
    const k2 = rot.out.trim();
    expect(rot.err).not.toContain(k2);
    expect([w.gw.backends.verify(k1), w.gw.backends.verify(k2)?.access, w.gw.backends.verify(kw)]).toEqual([undefined, 'read', { id: 'alpha', keyId: rwId, access: 'readwrite' }]);
    // Without the flag everything means the read-write key, as it always did.
    const rotW = await cli(['backend', 'rotate', 'alpha', ...s]);
    expect(rotW.out).toMatch(/^aiob_[\w-]{43}\n$/);
    const kw2 = rotW.out.trim();
    expect([w.gw.backends.verify(kw), w.gw.backends.verify(kw2)?.access, w.gw.backends.verify(k2)?.access]).toEqual([undefined, 'readwrite', 'read']);

    // revoke --read: only the read key goes.
    const rev = await cli(['backend', 'revoke', 'alpha', '--read', ...s]);
    expect(rev).toMatchObject({ code: 0, out: '' });
    expect(rev.err).toMatch(/backend alpha has no read key now/);
    expect(w.gw.backends.verify(k2)).toBeUndefined();
    expect(w.gw.backends.list()).toEqual([{ backend: 'alpha', access: 'readwrite', keyId: w.gw.backends.verify(kw2)!.keyId, createdAt: expect.any(Number) }]);
    for (const sub of ['key', 'rotate', 'revoke']) expect(await main(['backend', sub, 'gamma', '--read', ...s]).catch((x: Error) => x)).toMatchObject({ code: 'unknown_backend' });

    // A level belongs to a key: with list or forget the flag is a usage error, and the daemon is not asked.
    const before = w.gw.backends.list();
    for (const argv of [['backend', 'list', '--read'], ['backend', 'ls', '--read'], ['backend', 'forget', 'alpha', '--read'], ['backend', '--read']]) {
      await expect(main([...argv, ...s])).rejects.toBeInstanceOf(ConfigError);
    }

    // A daemon from before read keys ignores the level and would hand out or replace the read-write key:
    // without `backends.access` in its hello, nothing is asked of it.
    const hello = LocalClient.prototype.hello;
    const asked = vi.spyOn(LocalClient.prototype, 'backendsKey');
    const older = vi.spyOn(LocalClient.prototype, 'hello').mockImplementation(async function (this: LocalClient, o) {
      const r = await hello.call(this, o);
      return { ...r, features: (r.features ?? []).filter((f) => f !== 'backends.access') };
    });
    try {
      for (const sub of ['key', 'rotate', 'revoke']) {
        const e = await main(['backend', sub, 'alpha', '--read', ...s]).catch((x: Error) => x);
        expect(e).toBeInstanceOf(ConfigError);
        expect((e as Error).message).toMatch(/does not know read keys/);
        expect(exitCodeFor(e)).toBe(2);
      }
      expect(asked).not.toHaveBeenCalled();
      expect(w.gw.backends.list()).toEqual(before);
      // The same daemon still does what it always did without the flag.
      expect((await cli(['backend', 'list', ...s])).code).toBe(0);
    } finally {
      older.mockRestore();
    }
    // And should a daemon answer about another level all the same, no key is printed.
    asked.mockImplementation(async () => ({ backend: 'alpha', op: 'rotate', key: 'aiob_test_key_not_real', keyId: '0123456789ab', createdAt: 1, closed: 0 }));
    try {
      const wrong = await cli(['backend', 'rotate', 'alpha', '--read', ...s]).catch((x: Error) => x);
      expect(wrong).toBeInstanceOf(Error);
      expect((wrong as Error).message).not.toContain('aiob_test_key_not_real');
      expect((wrong as Error).message).toMatch(/did not answer about a read key/);
    } finally {
      asked.mockRestore();
    }
    expect(w.gw.backends.list()).toEqual(before);
  });

  it('a wrong token is refused (exit 77) #SE-3', async () => {
    const w = await daemon();
    writeFileSync(tokenPath(w.config.socketPath), 'not-the-token\n', { mode: 0o600 });
    const e = await main(['explain', 'x', '--socket', w.config.socketPath]).catch((x: Error) => x);
    expect(exitCodeFor(e)).toBe(77);
  });
});
