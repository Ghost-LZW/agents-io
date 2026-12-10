import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { PRESETS_LIMITS, PresetsSaveArgs, SavedPresets, SessionCreateArgs, defaultPresetFor, presetFor, removePreset, savePreset, type HarnessSettingsSchema, type Preset } from '../src/index.js';

/*
 * Feature `presets`: what New agent chooses saved under a name, for all machines or one; one default
 * per scope; a rename or a move replaces in one change; a credential only by reference.
 */
const schema: HarnessSettingsSchema = { kind: 'claude-code', settings: [{ key: 'ANTHROPIC_API_KEY', in: 'env', type: 'string', secret: true }] };

const saved = (r: ReturnType<typeof savePreset>): Preset[] => {
  if (!r.ok) throw new Error(r.message);
  return r.presets;
};

describe('presets', () => {
  it('saved and read back as saved; the same name in the same scope replaced in its place, in another scope kept apart #presets #HS-4', () => {
    let ps: Preset[] = [];
    ps = saved(savePreset(ps, { preset: { name: '快速 fast', scope: {}, kind: 'claude-code', model: 'sonnet', effort: 'low', aliases: { subagent: 'claude-haiku-4-5' }, settings: { 'permissions.defaultMode': 'plan' }, env: { A: 'x', ANTHROPIC_API_KEY: { secret: 'gw-key' } } } }, 10, schema));
    ps = saved(savePreset(ps, { preset: { name: '快速 fast', scope: { machine: 'box-a' }, kind: 'claude-code', provider: 'endpoint:gw' } }, 11, schema));
    ps = saved(savePreset(ps, { preset: { name: 'deep', scope: {}, kind: 'codex' } }, 12));
    expect(Value.Check(SavedPresets, JSON.parse(JSON.stringify(ps)))).toBe(true);
    expect(ps.map((p) => [p.name, p.scope.machine ?? '*', p.at])).toEqual([['快速 fast', '*', 10], ['快速 fast', 'box-a', 11], ['deep', '*', 12]]);
    expect(ps[0]).toEqual({ name: '快速 fast', scope: {}, kind: 'claude-code', model: 'sonnet', effort: 'low', aliases: { subagent: 'claude-haiku-4-5' }, settings: { 'permissions.defaultMode': 'plan' }, env: { A: 'x', ANTHROPIC_API_KEY: { secret: 'gw-key' } }, at: 10 });
    // Saved again under its name: replaced whole, in its place.
    ps = saved(savePreset(ps, { preset: { name: '快速 fast', scope: {}, kind: 'claude-code', model: 'opus' } }, 13));
    expect(ps[0]).toEqual({ name: '快速 fast', scope: {}, kind: 'claude-code', model: 'opus', at: 13 });
    expect(ps).toHaveLength(3);
    expect(removePreset(ps, { name: 'deep' })).toMatchObject({ ok: true, presets: [{ name: '快速 fast' }, { name: '快速 fast' }] });
    expect(removePreset(ps, { name: 'deep', scope: { machine: 'box-a' } })).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('one default per scope: saving one clears the other of its scope only; a machine\'s default over all machines\' #presets #HS-4', () => {
    let ps: Preset[] = [];
    ps = saved(savePreset(ps, { preset: { name: 'a', scope: {}, kind: 'claude-code', default: true } }, 1));
    ps = saved(savePreset(ps, { preset: { name: 'm', scope: { machine: 'box-a' }, kind: 'claude-code', default: true } }, 2));
    ps = saved(savePreset(ps, { preset: { name: 'b', scope: {}, kind: 'codex', default: true } }, 3));
    expect(ps.filter((p) => p.default).map((p) => p.name)).toEqual(['m', 'b']);
    expect(ps.find((p) => p.name === 'a')).not.toHaveProperty('default');
    expect(defaultPresetFor(ps, 'box-a')?.name).toBe('m');
    expect(defaultPresetFor(ps, 'local')?.name).toBe('b');
    expect(defaultPresetFor([], 'local')).toBeUndefined();
  });

  it('from renames or moves one in one change; refused when it is not there or the new name is taken there #presets #HS-4', () => {
    let ps: Preset[] = [];
    ps = saved(savePreset(ps, { preset: { name: 'a', scope: {}, kind: 'claude-code' } }, 1));
    ps = saved(savePreset(ps, { preset: { name: 'b', scope: {}, kind: 'claude-code' } }, 2));
    ps = saved(savePreset(ps, { preset: { name: 'c', scope: { machine: 'box-a' }, kind: 'claude-code', effort: 'high' }, from: { name: 'a' } }, 3));
    expect(ps.map((p) => `${p.name}@${p.scope.machine ?? '*'}`)).toEqual(['c@box-a', 'b@*']);
    expect(savePreset(ps, { preset: { name: 'x', scope: {}, kind: 'claude-code' }, from: { name: 'a' } }, 4)).toMatchObject({ ok: false, code: 'not_found' });
    expect(savePreset(ps, { preset: { name: 'b', scope: {}, kind: 'claude-code' }, from: { name: 'c', scope: { machine: 'box-a' } } }, 5)).toMatchObject({ ok: false, code: 'preset_exists' });
    // Renamed onto itself: just saved.
    expect(saved(savePreset(ps, { preset: { name: 'b', scope: {}, kind: 'codex' }, from: { name: 'b' } }, 6))).toHaveLength(2);
  });

  it('a credential only by reference, never in clear (and never echoed); a provider only for one machine; names and limits #presets #HS-4', () => {
    const plain = savePreset([], { preset: { name: 'p', scope: {}, kind: 'claude-code', env: { ANTHROPIC_API_KEY: 'sk-made-up' } } }, 1, schema);
    expect(plain).toMatchObject({ ok: false, code: 'invalid_frame', fields: ['preset.env'] });
    expect(JSON.stringify(plain)).not.toContain('sk-made-up');
    expect(savePreset([], { preset: { name: 'p', scope: {}, kind: 'claude-code', settings: { 'env.ANTHROPIC_API_KEY': 'sk-made-up' } } }, 1, schema)).toMatchObject({ ok: false, fields: ['preset.settings'] });
    expect(savePreset([], { preset: { name: 'p', scope: {}, kind: 'claude-code', provider: 'endpoint:gw' } }, 1)).toMatchObject({ ok: false, fields: ['preset.provider'] });
    expect(savePreset([], { preset: { name: 'a\nb', scope: {}, kind: 'claude-code' } }, 1)).toMatchObject({ ok: false, fields: ['preset.name'] });
    expect(savePreset([], { preset: { name: '   ', scope: {}, kind: 'claude-code' } }, 1)).toMatchObject({ ok: false });
    expect(savePreset([], { preset: { name: '字'.repeat(64), scope: {}, kind: 'claude-code' } }, 1)).toMatchObject({ ok: true });
    expect(savePreset([], { preset: { name: '字'.repeat(65), scope: {}, kind: 'claude-code' } }, 1)).toMatchObject({ ok: false });
    expect(savePreset([], { preset: { name: 'p', scope: {}, kind: 'claude-code', env: { LONG: 'y'.repeat(32769) } } }, 1)).toMatchObject({ ok: false });
    let ps: Preset[] = [];
    for (let i = 0; i < PRESETS_LIMITS.presets; i++) ps = saved(savePreset(ps, { preset: { name: `p${i}`, scope: {}, kind: 'claude-code' } }, i));
    expect(savePreset(ps, { preset: { name: 'one more', scope: {}, kind: 'claude-code' } }, 1)).toMatchObject({ ok: false, code: 'limit' });
    expect(Value.Check(PresetsSaveArgs, { preset: { name: 'p', scope: {}, kind: 'claude-code', other: 1 } })).toBe(false);
  });

  it('a create names one for its machine: that machine\'s first, else the all-machines one #session.create.preset #HS-4', () => {
    let ps: Preset[] = [];
    ps = saved(savePreset(ps, { preset: { name: 'p', scope: {}, kind: 'claude-code', effort: 'low' } }, 1));
    ps = saved(savePreset(ps, { preset: { name: 'p', scope: { machine: 'box-a' }, kind: 'claude-code', effort: 'high' } }, 2));
    expect(presetFor(ps, 'p', 'box-a')?.effort).toBe('high');
    expect(presetFor(ps, 'p', 'local')?.effort).toBe('low');
    expect(presetFor(ps, 'q', 'local')).toBeUndefined();
    expect(Value.Check(SessionCreateArgs, { preset: 'p' })).toBe(true);
  });
});
