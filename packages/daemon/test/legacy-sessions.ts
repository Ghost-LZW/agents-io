import { ModuleRegistry } from '@agents-io/kernel';
import type { KernelContext, ModuleManifest } from '@agents-io/protocol';
import { builtinModules } from '../src/bundle.js';
import { daemon } from './helpers.js';

export async function legacySessions() {
  const raw = { harnesses: { cc: { use: 'claude-code' } }, agents: { coder: { harness: 'cc' } }, defaultAgent: 'coder' };
  let kernel!: KernelContext;
  const plugin: ModuleManifest<undefined> = { id: 'xm-hub', kind: 'feature', setup: (ctx) => ((kernel = ctx), {}) };
  const world = await daemon({ raw, moduleRegistry: new ModuleRegistry([...builtinModules.modules, plugin]) });
  const keys = ['', '  ', 'valid'];
  for (const key of keys) world.gw.hub.log.append(key, {
    ts: Date.now(), harness: 'cc', level: 'primary', audience: 'status', durability: 'durable',
    body: { t: 'session.archived', archived: false, by: 'me' },
  });
  return { world, keys, kernel };
}
