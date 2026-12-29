import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import type { GroupFile } from './wire.js';

// Neither the caller nor the uploader chooses a destination. Only a safe suffix survives.
export class AgentFiles {
  private readonly copies = new Map<string, { dir: string; path: string; session: string; turn: string }>();

  save(session: string, turn: string, post: string, file: GroupFile, bytes: Buffer): string {
    const key = JSON.stringify([session, turn, post, file.sha256]);
    const prior = this.copies.get(key);
    if (prior) return prior.path;
    if (this.copies.size >= 32) throw new Error('too many active attachment downloads');
    const suffix = extname(file.name);
    const dir = mkdtempSync(join(tmpdir(), 'aio-group-'));
    const path = join(dir, 'attachment' + (/^\.[a-z0-9]{1,12}$/i.test(suffix) ? suffix : '.bin'));
    try {
      writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
      this.copies.set(key, { dir, path, session, turn });
      return path;
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  clear(session?: string, turn?: string) {
    for (const [key, item] of this.copies) {
      if (session !== undefined && (item.session !== session || item.turn !== turn)) continue;
      try {
        rmSync(item.dir, { recursive: true, force: true });
        this.copies.delete(key);
      } catch { /* retry at shutdown without interrupting turn completion */ }
    }
  }
}
