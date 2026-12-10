import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { HarnessSettingsSchema } from '@agents-io/protocol';
import { SETTINGS_SCHEMA } from '../src/settings-schema.gen.js';

/* Feature `harness.settings`: the module's schema, generated from what the harness publishes (scripts/refresh-harness-settings.mjs). */
describe('codex settings schema', () => {
  it('reads as a HarnessSettingsSchema: each key once, the common ones first in their order #harness.settings #HS-1', () => {
    expect(Value.Check(HarnessSettingsSchema, SETTINGS_SCHEMA)).toBe(true);
    expect(SETTINGS_SCHEMA.kind).toBe('codex');
    const ids = SETTINGS_SCHEMA.settings.map((s) => `${s.in}:${s.key}`);
    expect(new Set(ids).size).toBe(ids.length);
    const common = SETTINGS_SCHEMA.settings.filter((s) => s.common !== undefined);
    expect(common.length).toBeGreaterThan(3);
    expect(SETTINGS_SCHEMA.settings.slice(0, common.length)).toEqual(common);
    expect(common.map((s) => s.common)).toEqual([...common.map((s) => s.common!)].sort((a, b) => a - b));
  });
});

describe('codex settings schema: what it holds', () => {
  it('config.toml keys by dotted path, references followed #HS-1', () => {
    const by = (key: string) => SETTINGS_SCHEMA.settings.find((s) => s.key === key);
    expect(by('sandbox_mode')).toMatchObject({ type: 'enum', enum: expect.arrayContaining(['read-only', 'workspace-write', 'danger-full-access']) });
    expect(by('approval_policy')).toMatchObject({ common: 1 });
    expect(by('sandbox_workspace_write.network_access')).toMatchObject({ type: 'boolean', default: false });
  });
});
