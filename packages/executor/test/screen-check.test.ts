import { describe, expect, it } from 'vitest';
import { paneScreenCheck } from '../src/query.js';
import type { ExecutorConfig } from '../src/config.js';
import type { PaneHerdr } from '../src/pane/herdr.js';

describe('executor pane.screen.check query (RF-17, OV-4)', () => {
  it('returns ONLY { matched: boolean }, strips ANSI, refuses non-consent tokens, and never leaks screen text #RF-17', async () => {
    const fakeHerdr = {
      check: async () => ({ ok: true as const, server: { name: 'default' } }),
      read: async () => 'PRIVATE_SCREEN_LINE\n\x1b[32maio-consent-abcdef123456\x1b[0m\n',
    } as unknown as PaneHerdr;
    const cfg = { pane: { server: 'default' } } as unknown as ExecutorConfig;

    const hit = await paneScreenCheck({ pane: 'p1', token: 'aio-consent-abcdef123456' }, cfg, fakeHerdr);
    expect(hit).toEqual({ ok: true, value: { matched: true } });
    expect(JSON.stringify(hit)).not.toContain('PRIVATE_SCREEN_LINE');

    const miss = await paneScreenCheck({ pane: 'p1', token: 'aio-consent-000000000000' }, cfg, fakeHerdr);
    expect(miss).toEqual({ ok: true, value: { matched: false } });

    // Rejects arbitrary screen probing tokens.
    const bad = await paneScreenCheck({ pane: 'p1', token: 'PRIVATE_SCREEN_LINE' }, cfg, fakeHerdr);
    expect(bad).toMatchObject({ ok: false, error: { code: 'invalid_args' } });
  });
});
