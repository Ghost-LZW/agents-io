import { utimesSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { writeModelsSource } from '../src/config.js';
import { liveModels, MODELS_RECHECK_MS } from '../src/models.js';
import { quietLog, setup } from './helpers.js';

/*
 * `aio exec models set` / `clear` reach a running executor without a restart (session-placement
 * §2.3): the `models` section is read again from the config file when the file changes, looked at
 * once a second at most; a file that no longer reads keeps the section it had.
 */
describe('the model resolver follows the config file', () => {
  it('set, cleared and broken: read again when the file changes, at most once a second; a broken file keeps the last section #PL-8', () => {
    const { configPath } = setup('http://127.0.0.1:1');
    const cfg: { path: string; models?: { list: string[]; resolve: string[]; timeoutMs?: number } } = { path: configPath };
    let t = 1_000_000;
    const lines: string[] = [];
    const section = liveModels(cfg, quietLog(lines), () => t);
    expect(section()).toBeUndefined();
    const set = { list: ['/opt/x/xm', 'model', 'list', '--for', 'agents-io'], resolve: ['/opt/x/xm', 'model', 'env', '{name}', '--for', 'agents-io'] };
    writeModelsSource(configPath, set);
    utimesSync(configPath, new Date(), new Date(Date.now() + 5_000));
    // Not looked at again within the second.
    expect(section()).toBeUndefined();
    t += MODELS_RECHECK_MS;
    expect(section()).toEqual(set);
    expect(cfg.models).toEqual(set);
    expect(lines.some((l) => l.startsWith('info: the model resolver was set'))).toBe(true);
    writeModelsSource(configPath, undefined);
    utimesSync(configPath, new Date(), new Date(Date.now() + 10_000));
    t += MODELS_RECHECK_MS;
    expect(section()).toBeUndefined();
    writeModelsSource(configPath, set);
    utimesSync(configPath, new Date(), new Date(Date.now() + 15_000));
    t += MODELS_RECHECK_MS;
    expect(section()).toEqual(set);
    // A file that does not read: the section stays, said once.
    writeFileSync(configPath, '{ not json');
    utimesSync(configPath, new Date(), new Date(Date.now() + 20_000));
    t += MODELS_RECHECK_MS;
    expect(section()).toEqual(set);
    t += MODELS_RECHECK_MS;
    expect(section()).toEqual(set);
    expect(lines.filter((l) => l.startsWith('warn: the config changed but does not read')).length).toBe(1);
    // A config with no file (a test's): as set.
    const bare = { path: `${configPath}.none`, models: set };
    expect(liveModels(bare, quietLog(), () => t)()).toEqual(set);
  });
});
