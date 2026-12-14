import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { sessionProviderWindow } from '@agents-io/protocol';
import { withProvider } from '../src/open-args.js';
import type { Instance } from '../src/config.js';
import { agyMenu } from '../src/agy-models.js';
import { PaneInput } from '../src/observe/input.js';
import { paneDriverFor } from '../src/pane/drivers.js';
import { askProvider, findProviders, providerLaunch, ProviderService } from '../src/providers.js';

const menu = [
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
  'gemini-4-neon-low\tGemini 4 Neon (Low)',
  'gemini-4-neon-low\tGemini 4 Neon (Low)',
  'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
  'gemini-4-carbon-high\tGemini 4 Carbon (High)',
  'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
  'gemini-pro-orchestrator\tOrchestrator (Carbon)',
  'example-high\tExample (Low)',
].join('\n');

it('folds only matching variants, resolves saved labels or IDs, and preserves fixed models and provider order', () => {
  const r = agyMenu('Update available\r\n\x1b[32m' + menu + '\x1b[0m\n', 'Gemini 4 Neon (XHigh)');
  expect(r).toEqual({ effort: 'xhigh', ids: [
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'high', 'xhigh'], isDefault: true, defaultEffort: 'high', contextWindow: 1048576 },
    { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', efforts: ['medium', 'high'], defaultEffort: 'medium', contextWindow: 1048576 },
    { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', contextWindow: 1048576 },
    { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', contextWindow: 1048576 },
    { id: 'example-high', name: 'Example (Low)' },
  ] });
  expect(agyMenu(menu, 'gemini-4-carbon-high').effort).toBe('high');
  expect(agyMenu(menu, 'gemini-4-carbon').ids[1]?.isDefault).toBe(true);
  expect(agyMenu(menu, 'Orchestrator (Carbon)').ids[3]?.isDefault).toBe(true);
  expect(agyMenu(menu, 'gone').ids.some(m => m.isDefault)).toBe(false);
});

it('asks the bound agy binary with its own home, caches it and never returns diagnostics', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aio-agy-list-'));
  try {
    const dir = join(home, 'my config');
    mkdirSync(dir);
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ model: 'Gemini 4 Neon (High)' }));
    const bin = join(home, 'my agy');
    writeFileSync(bin, '#!/bin/sh\n[ "$#" = 1 ] && [ "$1" = models ] && [ "$ANTIGRAVITY_CLI_CONFIG_DIR" = "$EXPECTED" ] || exit 3\ncat <<EOF\n' + menu + '\nEOF\n', { mode: 0o700 });
    const ctx = { home, env: { HOME: home, PATH: '/bin:/usr/bin' }, launcherConfigs: [], instances: [
      { name: 'unrelated', kind: 'acp', launch: { flavor: 'gemini', command: 'agy' } },
      { name: 'desk', kind: 'acp', launch: { flavor: 'agy', command: bin }, env: { ANTIGRAVITY_CLI_CONFIG_DIR: dir, EXPECTED: dir } },
    ] };
    const svc = new ProviderService(() => ctx);
    const id = 'agy:~/my config';
    const reports = () => svc.list({ id }).then(r => r.providers);
    expect(await reports()).toMatchObject([{ id, default: true, usedBy: ['instance:desk'], model: 'gemini-4-neon', effort: 'high', models: { state: 'ok', via: 'agy models' } }]);
    const providers = await reports();
    for (const model of ['Gemini 4 Neon (XHigh)', 'gemini-4-neon', 'gemini-4-neon-low', 'Orchestrator (Neon)'])
      expect(sessionProviderWindow(providers, { kind: 'agy', model, instance: 'desk' })).toBe(1048576);
    for (const model of ['gemini-4-neon-max', 'example-high', 'gemini-future'])
      expect(sessionProviderWindow(providers, { kind: 'agy', model, instance: 'desk' })).toBeUndefined();
    expect(providerLaunch(id, ctx)?.launch.env).toEqual({ ANTIGRAVITY_CLI_CONFIG_DIR: dir });
    const instance = { ...ctx.instances[1], profiles: {}, options: {}, run: {} } as unknown as Instance;
    const plan = withProvider({ instance, args: { cwd: home, run: { harness: 'desk', model: 'gemini-4-neon', profile: 'restricted', provider: id } } }, providerLaunch(id, ctx), false);
    expect(plan.ok && plan.value.args.run.env).toBeUndefined();
    writeFileSync(bin, '#!/bin/sh\necho private-diagnostic >&2\nexit 1\n');
    expect((await reports())[0]?.models?.state).toBe('ok');
    const failed = await svc.list({ id, refresh: true });
    expect(failed.providers[0]?.models?.state).toBe('failed');
    expect(JSON.stringify(failed)).not.toContain('private-diagnostic');
    for (const command of ['echo "Please sign in to the CLI: private-diagnostic" >&2\nexit 1', 'echo "Please sign in to the CLI: private-diagnostic"']) {
      writeFileSync(bin, '#!/bin/sh\n' + command + '\n');
      const result = await svc.list({ id, refresh: true });
      expect(result.providers[0]?.models).toMatchObject({ state: 'failed', message: 'Antigravity sign-in required' });
      expect(JSON.stringify(result)).not.toContain('private-diagnostic');
    }
    writeFileSync(bin, '#!/bin/sh\necho invalid-response\n');
    expect((await askProvider(findProviders(ctx).find(p => p.report.id === id)!)).models.state).toBe('failed');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it('restores the same requested effort after /model resets it, clears it on a fixed model and avoids duplicate sends', async () => {
  const sent: string[] = [];
  const rule = '─'.repeat(72);
  let box = '';
  const pane = {
    where: () => 'test', holds: async () => true, status: async () => undefined,
    read: async () => {
      const id = box.startsWith('/model ') ? box.slice(7) : undefined;
      const menu = id ? [
        id === 'gemini-4-carbon' ? '> Gemini 4 Carbon (Medium)  gemini-4-carbon-medium' : '> Orchestrator (Carbon)  ' + id,
        '↑/↓ Navigate · enter Select · tab Complete',
        'esc to cancel',
      ] : ['? for shortcuts'];
      return [rule, '> ' + box, rule, ...menu].join('\n');
    },
    paste: async (s: string) => { box = s; return true; },
    enter: async () => { sent.push(box); box = ''; return true; },
    key: async () => true,
  };
  const input = new PaneInput({ kind: 'agy', pane: () => pane, step: () => {}, emit: () => {},
    controls: paneDriverFor('acp')!.controlCommands, pace: { delayMs: [2, 2, 2], readyEveryMs: 10 } });
  input.launched({ model: 'gemini-4-neon', effort: 'high' });
  await input.applyRun({ model: 'gemini-4-carbon', effort: 'high' });
  await input.applyRun({ model: 'gemini-4-carbon', effort: 'high' });
  await input.applyRun({ model: 'gemini-4-carbon' });
  await input.applyRun({ model: 'gemini-pro-orchestrator' });
  expect(sent).toEqual(['/model gemini-4-carbon', '/effort high', '/model gemini-4-carbon', '/model gemini-pro-orchestrator']);
});
