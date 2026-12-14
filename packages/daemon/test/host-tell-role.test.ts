import { describe, expect, it } from 'vitest';
import { LocalClient } from '@agents-io/kernel';
import type { FakeTurnScript } from '@agents-io/testkit';
import { cli } from './cli-helpers.js';
import { cleanups, daemon, type World } from './helpers.js';

/*
 * `aio tell|ask role:<label>` works from every caller the plain session-key form works from: the host CLI (with and
 * without `--from`), a client, a session over reach; a refusal names the field (session.role.address; INVARIANTS SI-12).
 */

const script: FakeTurnScript = async (t) => {
  t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
};

const items = (w: World, target: string) =>
  w.gw.listen.manager.db.prepare("SELECT from_id AS fromId, summary FROM listen_items WHERE target = ? AND state IN ('pending', 'delivered') ORDER BY seq").all(target) as { fromId: string; summary: string }[];

async function world() {
  const w = await daemon({ script });
  const owner = await w.client();
  for (const k of ['s:lead', 's:worker']) await owner.createSession({ sessionKey: k });
  await owner.setSessionRole('s:lead', 'homelab');
  return { w, owner };
}

describe('role addressing from the host CLI and a client #SI-12', () => {
  it('aio tell role:<label> from the host CLI, with and without --from, reaches the holder; the plain key form answers alike', async () => {
    const { w } = await world();
    const sock = ['--socket', w.config.socketPath];
    const plain = await cli(['tell', 's:lead', 'plain', ...sock]);
    expect(plain).toMatchObject({ code: 0, err: '' });
    const bare = await cli(['tell', 'role:homelab', 'no from', ...sock]);
    expect(bare).toMatchObject({ code: 0, err: '' });
    const from = await cli(['tell', 'role:homelab', 'with from', '--from', 's:worker', ...sock]);
    expect(from).toMatchObject({ code: 0, err: '' });
    const json = await cli(['tell', 'role:homelab', 'as json', '--json', ...sock]);
    expect(JSON.parse(json.out)).toMatchObject({ role: 'homelab', to: 's:lead', itemId: expect.any(String) });
    expect(items(w, 's:lead').map((i) => [i.fromId, i.summary])).toEqual(expect.arrayContaining([['s:worker', 'with from'], expect.arrayContaining(['no from']), expect.arrayContaining(['as json'])]));
    // A role nobody holds: a tell is held (exit 0), an ask is unknown_recipient (65), also with --from.
    const held = await cli(['tell', 'role:nobody', 'later', '--from', 's:worker', ...sock]);
    expect(held.code).toBe(0);
    expect(held.out).toMatch(/^queued li_\w+ \(1 queued\)\n$/);
    expect(held.err).toMatch(/No live session holds this role\. Notice held for the next holder\..*aio role list/);
    expect(items(w, 'role:nobody').map((i) => i.summary)).toEqual(['later']);
    const args = ['ask', 'role:nobody', 'ready?', '--from', 's:worker', ...sock];
    const ask = await cli(args);
    expect(ask.code).toBe(65);
    expect(ask.out).toMatch(/^unknown_recipient ask_\w+\n$/);
    expect(ask.err).toMatch(/No live session holds this role\. Request not delivered\..*aio role list/);
    const rejected = await cli([...args, '--json']);
    expect(rejected).toMatchObject({ code: 65, err: '' });
    expect(JSON.parse(rejected.out)).toMatchObject({
      delivery: 'unknown_recipient', role: 'nobody', reason: expect.stringMatching(/no live session holds the role "nobody"/),
    });
    expect(items(w, 'role:nobody').map((i) => i.summary)).toEqual(['later']);
  });

  it('aio ask role:<label> from the host CLI reaches the holder (with a waiter), with and without --from', async () => {
    const { w } = await world();
    const sock = ['--socket', w.config.socketPath];
    const bare = await cli(['ask', 'role:homelab', 'who?', '--waiter', 's:worker', '--json', ...sock]);
    expect(bare.code).toBe(0);
    expect(JSON.parse(bare.out)).toMatchObject({ role: 'homelab', to: 's:lead', requestId: expect.any(String) });
    const from = await cli(['ask', 'role:homelab', 'who again?', '--from', 's:worker', '--waiter', 's:worker', '--json', ...sock]);
    expect(from.code).toBe(0);
    expect(JSON.parse(from.out)).toMatchObject({ role: 'homelab', to: 's:lead' });
  });

  it('a client (owner connection) and a session over reach tell and ask role:<label>', async () => {
    const { w, owner } = await world();
    expect(await owner.tell({ target: 'role:homelab', line: 'from a client' })).toMatchObject({ role: 'homelab', to: 's:lead' });
    expect(await owner.tell({ target: 'role:homelab', line: 'from a client as', from: 's:worker' })).toMatchObject({ role: 'homelab', to: 's:lead' });
    const { token } = w.gw.sessionTokens.mint({ hostId: 'h_aaaaaaaaaaaaaaaa', sessionKey: 's:worker', agent: 'default', machineId: null, bid: null });
    const worker = await LocalClient.connect(w.config.socketPath, { token });
    cleanups.push(() => worker.close());
    expect(await worker.tell({ target: 'role:homelab', line: 'from reach' })).toMatchObject({ role: 'homelab', to: 's:lead' });
    expect(await worker.ask({ target: 'role:homelab', line: 'q', waiter: { session: 's:worker' } })).toMatchObject({ role: 'homelab', to: 's:lead' });
    expect(items(w, 's:lead').map((i) => i.summary)).toEqual(expect.arrayContaining(['from a client', 'from a client as', 'from reach']));
  });

  it('a refusal names the field: a bad target, a line too long, an empty role', async () => {
    const { w, owner } = await world();
    const sock = ['--socket', w.config.socketPath];
    const long = await cli(['tell', 'role:homelab', 'x'.repeat(300), ...sock]);
    expect(long.code).not.toBe(0);
    expect(long.err).toMatch(/\/line: /);
    expect(long.err).not.toMatch(/Expected union value/);
    const bad = await owner.request({ type: 'session.tell', target: 'role:' + 'x'.repeat(600), line: 'hi' } as never);
    expect(bad).toMatchObject({ ok: false, error: { code: 'invalid_frame', message: expect.stringMatching(/^\/target: /) } });
    const none = await cli(['tell', 'role:', 'hi', ...sock]);
    expect(none.code).toBe(65);
    expect(none.out).toMatch(/names no role/);
    const askNone = await cli(['ask', 'role:  ', 'hi', ...sock]);
    expect(askNone.code).toBe(65);
    expect(askNone.out).toMatch(/names no role/);
  });
});
