import { createHash } from 'node:crypto';
import type { KernelDatabase } from '@agents-io/protocol';
import { WireError, type GroupFile } from './wire.js';

export const PART = 42 * 1024;
export const MAX_FILE = 10 * 1024 * 1024;
const bad = () => new WireError(400, 'bad_file', 'invalid or incomplete group file');

export function checkPart(id: unknown, index: unknown, data: unknown): { id: string; index: number; data: string } {
  if (
    typeof id !== 'string' ||
    !/^[a-f0-9]{32}$/.test(id) ||
    typeof index !== 'number' ||
    !Number.isInteger(index) ||
    index < 0 ||
    index >= Math.ceil(MAX_FILE / PART) ||
    typeof data !== 'string' ||
    !data.length ||
    data.length > (PART * 4) / 3
  )
    throw bad();
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data || bytes.length + index * PART > MAX_FILE) throw bad();
  return { id, index, data };
}

export function checkFile(value: unknown): GroupFile {
  const f = value as GroupFile;
  if (
    !f ||
    typeof f.id !== 'string' ||
    !/^[a-f0-9]{32}$/.test(f.id) ||
    typeof f.name !== 'string' ||
    !f.name.trim() ||
    f.name.length > 240 ||
    /[\x00-\x1f\x7f/\\\u202a-\u202e\u2066-\u2069]/.test(f.name) ||
    typeof f.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(f.sha256) ||
    !Number.isSafeInteger(f.size) ||
    f.size < 1 ||
    f.size > MAX_FILE ||
    typeof f.mime !== 'string' ||
    !/^[\w.+-]{1,64}\/[\w.+-]{1,96}$/.test(f.mime)
  )
    throw bad();
  return { id: f.id, name: f.name, size: f.size, mime: f.mime, sha256: f.sha256 };
}

// Parts are immutable. A post, never a bare file id, grants read access.
export class GroupFiles {
  private q;
  constructor(
    db: KernelDatabase,
    private now: () => number,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS module_mailbox_parts (
      room TEXT, sender TEXT, file TEXT, part INTEGER, data TEXT NOT NULL, at INTEGER, linked INTEGER DEFAULT 0,
      PRIMARY KEY(room,sender,file,part))`);
    this.q = {
      put: db.prepare('INSERT INTO module_mailbox_parts(room,sender,file,part,data,at) VALUES(?,?,?,?,?,?)'),
      get: db.prepare('SELECT data FROM module_mailbox_parts WHERE room=? AND sender=? AND file=? AND part=?'),
      staged: db.prepare('SELECT count(*) AS n FROM module_mailbox_parts WHERE sender=? AND linked=0'),
      count: db.prepare('SELECT count(*) AS n FROM module_mailbox_parts'),
      bind: db.prepare('UPDATE module_mailbox_parts SET linked=1, at=? WHERE room=? AND sender=? AND file=?'),
      drop: db.prepare('DELETE FROM module_mailbox_parts WHERE room=? AND sender=? AND file=? AND linked=0'),
      prune: db.prepare(`DELETE FROM module_mailbox_parts WHERE (at < ? OR (linked=0 AND at < ?))
        AND (room,sender,file) NOT IN (SELECT json_extract(event,'$.group'),json_extract(event,'$.sender'),json_extract(event,'$.id')
          FROM module_mailbox_outbox WHERE json_extract(event,'$.action')='file')`),
    };
  }
  prune(before: number) {
    this.q.prune.run(before, this.now() - 86400000);
  }
  drop(room: string, sender: string, id: string) {
    this.q.drop.run(room, sender, id);
  }
  bind(room: string, sender: string, id: string) {
    this.q.bind.run(this.now(), room, sender, id);
  }
  read(room: string, sender: string, id: string, index: number) {
    return (this.q.get.get(room, sender, id, index) as { data: string } | undefined)?.data;
  }
  put(room: string, sender: string, id: string, index: number, data: string) {
    checkPart(id, index, data);
    const prior = this.read(room, sender, id, index);
    if (prior === data) return;
    if (prior !== undefined) throw bad();
    // Keep abandoned uploads bounded even when the daemon runs for months.
    if (!index) this.q.prune.run(0, this.now() - 86400000);
    if ((this.q.staged.get(sender) as { n: number }).n >= 3 * Math.ceil(MAX_FILE / PART)) throw new WireError(413, 'quota', 'too many staged file parts');
    if ((this.q.count.get() as { n: number }).n >= 8192) throw new WireError(413, 'quota', 'group file storage full');
    this.q.put.run(room, sender, id, index, data, this.now());
  }
  parts(room: string, sender: string, file: GroupFile) {
    const hash = createHash('sha256');
    const parts = [];
    for (let index = 0; index * PART < file.size; index++) {
      const data = this.read(room, sender, file.id, index);
      if (!data) throw bad();
      const bytes = Buffer.from(data, 'base64');
      if (bytes.length !== Math.min(PART, file.size - index * PART)) throw bad();
      hash.update(bytes);
      // Keep one immutable copy. Outbox references are materialized only for the current transport batch.
      parts.push({ id: file.id, index, data: '' });
    }
    if (hash.digest('hex') !== file.sha256) throw bad();
    return parts;
  }
}
