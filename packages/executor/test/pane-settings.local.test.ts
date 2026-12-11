import { describe, expect, it } from 'vitest';
import { paneSettings } from '../src/config.js';

describe('pane settings', () => {
  it('never retires a tab for being quiet unless the deployment opts in #PL-9', () => {
    const none = paneSettings({}, (p) => p);
    expect(none.closeIdleMs).toBe(false);
    expect(none.maxOpenTabs).toBe(false);
    const opted = paneSettings({ pane: { closeIdleMs: 600_000, maxOpenTabs: 20 } }, (p) => p);
    expect(opted.closeIdleMs).toBe(600_000);
    expect(opted.maxOpenTabs).toBe(20);
  });
});
