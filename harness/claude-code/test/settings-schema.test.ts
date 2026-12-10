import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { HarnessSettingsSchema } from '@agents-io/protocol';
import { SETTINGS_SCHEMA } from '../src/settings-schema.gen.js';

/* Feature `harness.settings`: the module's schema, generated from what the harness publishes (scripts/refresh-harness-settings.mjs). */
describe('claude-code settings schema', () => {
  it('reads as a HarnessSettingsSchema: each key once, the common ones first in their order #harness.settings #HS-1', () => {
    expect(Value.Check(HarnessSettingsSchema, SETTINGS_SCHEMA)).toBe(true);
    expect(SETTINGS_SCHEMA.kind).toBe('claude-code');
    const ids = SETTINGS_SCHEMA.settings.map((s) => `${s.in}:${s.key}`);
    expect(new Set(ids).size).toBe(ids.length);
    const common = SETTINGS_SCHEMA.settings.filter((s) => s.common !== undefined);
    expect(common.length).toBeGreaterThan(3);
    expect(SETTINGS_SCHEMA.settings.slice(0, common.length)).toEqual(common);
    expect(common.map((s) => s.common)).toEqual([...common.map((s) => s.common!)].sort((a, b) => a - b));
  });
});

describe('claude-code settings schema: what it holds', () => {
  it('settings.json keys by dotted path and the documented variables, credentials marked #HS-1', () => {
    const by = (key: string, where = 'settings') => SETTINGS_SCHEMA.settings.find((s) => s.key === key && s.in === where);
    expect(by('permissions.defaultMode')).toMatchObject({ type: 'enum', common: 1 });
    expect(by('CLAUDE_CODE_SUBAGENT_MODEL', 'env')).toMatchObject({ common: 2 });
    expect(by('ANTHROPIC_API_KEY', 'env')).toMatchObject({ secret: true });
    expect(by('CLAUDE_CODE_MAX_OUTPUT_TOKENS', 'env')?.secret).toBeUndefined();
    expect(by('env')).toBeUndefined();
    expect(SETTINGS_SCHEMA.settings.filter((s) => s.in === 'env').length).toBeGreaterThan(100);
  });
});
