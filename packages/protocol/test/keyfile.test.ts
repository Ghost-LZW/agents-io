import { chmodSync, mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { KeyfileError, checkPrivateDir, ensurePrivateDir, readPrivateFile, writePrivateFile } from '../src/index.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'aio-keyfile-'));

const problem = (f: () => unknown): string | undefined => {
  try {
    f();
  } catch (e) {
    if (e instanceof KeyfileError) return e.problem;
    throw e;
  }
  return undefined;
};

describe('owner-only key files (an executor machine token, the host token)', () => {
  it('a new file is 0600 in a 0700 directory created with its parents, written whole, with no temp file left #HQ-7 #SE-2', () => {
    const dir = join(tmp(), 'state', 'hosts', 'h_x');
    ensurePrivateDir(dir);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const file = join(dir, 'token');
    writePrivateFile(file, 'aiom_secret\n');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readPrivateFile(file)).toBe('aiom_secret\n');
    writePrivateFile(file, 'second');
    expect(readPrivateFile(file)).toBe('second');
    expect(readdirSync(dir)).toEqual(['token']);
  });

  it('refuses a missing file, a directory, a file others can read, and a directory others can write #HQ-7 #SE-2', () => {
    const dir = tmp();
    expect(problem(() => readPrivateFile(join(dir, 'none')))).toBe('missing');
    expect(problem(() => readPrivateFile(dir))).toBe('not_file');
    const loose = join(dir, 'loose');
    writeFileSync(loose, 'x', { mode: 0o644 });
    chmodSync(loose, 0o644);
    expect(problem(() => readPrivateFile(loose))).toBe('mode');
    expect(() => readPrivateFile(loose)).toThrow(/accessible to other users/);

    const open = join(dir, 'open');
    mkdirSync(open);
    chmodSync(open, 0o777);
    expect(problem(() => checkPrivateDir(open))).toBe('dir_mode');
    expect(problem(() => ensurePrivateDir(open, 'state directory'))).toBe('dir_mode');
    expect(() => checkPrivateDir(open, 'state directory')).toThrow(/^state directory .* is writable by other users/);
    // A sticky shared directory (like /tmp) too: others could plant names in it.
    const sticky = join(dir, 'sticky');
    mkdirSync(sticky);
    chmodSync(sticky, 0o1777);
    expect(problem(() => checkPrivateDir(sticky))).toBe('dir_mode');
    // An existing private directory passes and keeps its mode.
    const ok = join(dir, 'ok');
    mkdirSync(ok, { mode: 0o700 });
    expect(problem(() => ensurePrivateDir(ok))).toBeUndefined();
  });
});
