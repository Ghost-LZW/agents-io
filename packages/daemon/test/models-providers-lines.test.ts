import { describe, expect, it } from 'vitest';
import { providerLines } from '../src/cli.js';

describe('aio models lists a machine\'s providers and their models (decision 84)', () => {
  it('a heading per provider, its model ids a few to a line, or why none', () => {
    const ids = ['opus-x', 'sonnet-x', 'haiku-x', 'gemini-4-neon[1m]', 'glm-5.1', 'dsv-4', 'kimi-3'].map((id) => ({ id }));
    expect(
      providerLines([
        { id: 'claude-code:~/.claude', kind: 'claude-code', home: '~/.claude', via: ['dir:~/.claude'], access: 'gateway', baseUrl: 'https://gw.example.com', default: true, models: { state: 'ok', ids } },
        { id: 'codex:~/.codex', kind: 'codex', home: '~/.codex', via: ['dir:~/.codex'], access: 'subscription', models: { state: 'failed', message: 'not signed in' } },
        { id: 'agy:~/.gemini', kind: 'agy', home: '~/.gemini', via: ['dir:~/.gemini'], access: 'subscription' },
      ]),
    ).toEqual([
      'provider claude-code:~/.claude (claude-code; gateway, https://gw.example.com, default)',
      '  opus-x  sonnet-x  haiku-x  gemini-4-neon[1m]  glm-5.1  dsv-4',
      '  kimi-3',
      'provider codex:~/.codex (codex; subscription)',
      '  models not listed: not signed in',
      'provider agy:~/.gemini (agy; subscription)',
      '  no model list',
    ]);
  });
});
