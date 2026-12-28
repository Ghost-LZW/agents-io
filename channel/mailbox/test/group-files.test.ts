import { createHash, randomBytes } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { paired, runCleanups, side, until } from './helpers.js';
import { mintLetterId } from '../src/ids.js';
import { MAX_FILE, PART } from '../src/group-files.js';

afterEach(runCleanups);

it('relays a full-size file peer to home to peer without putting bytes in history', async () => {
  const home = await side(),
    a = await side(),
    b = await side();
  const pals = [await paired(home, a), await paired(home, b)];
  const {
    group: { id },
  } = home.box.groups.create('Files');
  for (const peer of [a, b]) {
    const { aSeesB } = pals.shift()!;
    home.box.groups.add(id, aSeesB);
    await until(() => peer.box.groups.list().invites[0]);
    peer.box.groups.join(id);
    await until(() => peer.box.groups.list().groups[0]);
  }
  expect(MAX_FILE).toBe(10 * 1024 * 1024);
  const bytes = randomBytes(MAX_FILE);
  const file = {
    id: randomBytes(16).toString('hex'),
    name: 'file.zip',
    mime: 'application/zip',
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  const post = mintLetterId();
  const groups = a.box.groups;
  expect(() => groups.post(id, { id: post, text: 'test', file })).toThrow();
  for (let i = 0; i * PART < bytes.length; i++) {
    const data = bytes.subarray(i * PART, (i + 1) * PART).toString('base64');
    groups.putFile(id, file.id, i, data);
    groups.putFile(id, file.id, i, data);
  }
  expect(() => groups.putFile(id, file.id, 0, 'YQ==')).toThrow();
  expect(() => groups.post(id, { text: 'bad', file: { ...file, sha256: '0'.repeat(64) } })).toThrow();
  groups.post(id, { id: post, text: 'test', file });
  const queued = a.box.store.outboxSize();
  expect(queued.bytes).toBeLessThan(128 * 1024);
  expect(queued.events).toBeLessThan(64);
  for (const peer of [home, a, b]) {
    const local = peer.box.groups;
    const seen = await until(() => local.history(id).posts[0], 15000);
    expect(seen.file).toEqual(file);
    expect(JSON.stringify(seen).length).toBeLessThan(1024);
    const parts = Array.from({ length: Math.ceil(file.size / PART) }, (_, i) =>
      Buffer.from(local.readFile(id, post, i).data, 'base64'),
    );
    expect(Buffer.concat(parts).equals(bytes)).toBe(true);
    expect(() => local.readFile(id, mintLetterId(), 0)).toThrow();
    expect(() => local.readFile(id, post, -1)).toThrow();
  }
  b.box.groups.leave(id);
  expect(() => b.box.groups.readFile(id, post, 0)).toThrow();
}, 30000);

it('rejects discarded, invalid, cross-room and non-member file parts', async () => {
  const home = await side(),
    peer = await side();
  const { aSeesB } = await paired(home, peer);
  const room = home.box.groups;
  const {
    group: { id },
  } = room.create('Files');
  const second = room.create('Other').group.id;
  const file = {
    id: randomBytes(16).toString('hex'),
    name: 'data.txt',
    mime: 'text/plain',
    size: 1,
    sha256: createHash('sha256').update('a').digest('hex'),
  };
  expect(() => room.putFile(id, file.id, 0, 'bad')).toThrow();
  expect(() => room.putFile(id, file.id, Math.ceil(MAX_FILE / PART), 'YQ==')).toThrow();
  room.putFile(id, file.id, 0, 'YQ==');
  expect(() => room.post(second, { text: 'wrong room', file })).toThrow();
  expect(() => room.post(id, { text: 'bad name', file: { ...file, name: '../bad' } })).toThrow();
  room.discardFile(id, file.id);
  expect(() => room.post(id, { text: 'deleted', file })).toThrow();
  room.add(id, aSeesB);
  await until(() => peer.box.groups.list().invites[0]);
  expect(() => peer.box.groups.putFile(id, file.id, 0, 'YQ==')).toThrow();
  const pal = home.box.store.pal(aSeesB)!;
  room.receive(pal, { type: 'group', action: 'join', group: id, invitation: 1 });
  expect(room.local(id)?.group.files).toBe(false);
  expect(() => room.putFile(id, file.id, 0, 'YQ==')).toThrow();
  expect(room.post(id, { text: 'still works' })).toMatchObject({ post: { text: 'still works' } });
  room.receive(pal, { type: 'group', action: 'file.hello', files: true, group: id, invitation: 1 });
  expect(room.local(id)?.group.files).toBe(true);
  expect(() =>
    room.receive(pal, {
      type: 'group',
      action: 'file',
      sender: home.box.card().id,
      group: id,
      invitation: 1,
      id: file.id,
      index: 0,
      data: 'YQ==',
    }),
  ).toThrow();
});
