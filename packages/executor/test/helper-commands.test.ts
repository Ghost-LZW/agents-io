import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { setup } from './helpers.js';

/*
 * A single-file `aio-exec` has no scripts beside its modules: the long-lived helpers it starts run
 * from this binary itself, so each one can watch what owns it (RS-11).
 */

describe('helpers the executor starts run from its own binary', () => {
  it('a codex spawn "own" instance gets `codex-own-guard` from this binary; stdio and other spawns get none #RS-11', async () => {
    const s = setup('ws://127.0.0.1:1');
    const cfg = JSON.parse(readFileSync(s.configPath, 'utf8'));
    cfg.harnesses = {
      own: { use: 'codex', transport: { kind: 'unix', spawn: 'own' } },
      shared: { use: 'codex', transport: { kind: 'unix', spawn: 'none', path: '/tmp/x.sock' } },
      plain: { use: 'codex' },
    };
    writeFileSync(s.configPath, JSON.stringify(cfg));
    const self = ['/usr/bin/node', '/opt/aio-exec/main.js'];
    const loaded = await loadConfig(s.configPath, {}, { stateDir: s.stateDir, self });
    const transport = (name: string) => (loaded.instances.get(name)!.launch as { transport: Record<string, unknown> }).transport;
    expect(transport('own').guardCommand).toEqual({ command: '/usr/bin/node', args: ['/opt/aio-exec/main.js', 'codex-own-guard'] });
    expect(transport('shared').guardCommand).toBeUndefined();
    expect(transport('plain').guardCommand).toBeUndefined();
  });
});
