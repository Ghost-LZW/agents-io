import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function writeCfg(harnesses: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'aio-exec-acp-'));
  dirs.push(dir);
  const file = join(dir, 'config.json');
  writeFileSync(
    file,
    JSON.stringify({
      hosts: { h_aaaaaaaaaaaaaaaa: { url: 'ws://127.0.0.1:1/executor' } },
      harnesses,
    }),
  );
  return file;
}

describe('executor acp harness config & profile validation #HC-1 #HX-2', () => {
  it('loads a valid acp instance with agy flavor and valid mode profiles', async () => {
    const file = writeCfg({
      agy: {
        use: 'acp',
        command: 'agy',
        args: ['acp'],
        flavor: 'agy',
        profiles: {
          restricted: { mode: 'default' },
          auto: { mode: 'auto' },
        },
      },
    });
    const cfg = await loadConfig(file, {});
    const inst = cfg.instances.get('agy');
    expect(inst?.kind).toBe('acp');
    expect(inst?.unavailable).toBeUndefined();
    expect(inst?.launch).toMatchObject({ command: 'agy', args: ['acp'], flavor: 'agy' });
  });

  it('rejects unknown acp flavor and invalid profile keys / empty mode on executor loadConfig', async () => {
    await expect(
      loadConfig(writeCfg({ badFlavor: { use: 'acp', command: 'agy', flavor: 'unknown-flavor' } }), {}),
    ).rejects.toThrow(/unknown ACP flavor/);

    await expect(
      loadConfig(writeCfg({ badProfileKey: { use: 'acp', command: 'agy', profiles: { bypass: { mode: 'auto', sandbox: 'none' } } } }), {}),
    ).rejects.toThrow(/an acp profile has only `mode`/);

    await expect(
      loadConfig(writeCfg({ emptyMode: { use: 'acp', command: 'agy', profiles: { restricted: { mode: '' } } } }), {}),
    ).rejects.toThrow(/profiles\.restricted\.mode: a session mode id/);
  });
});
