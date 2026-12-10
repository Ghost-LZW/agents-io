import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { EXEC_RUN_FIELDS, RunSpec, SessionCreateArgs, defaultLayers, execRefusedField, mergeLayers, nestSettings, runEnvValues, setDefault, type SettingsDefaults } from '../src/index.js';

/*
 * Features `harness.settings`, `settings.defaults` and `session.create.settings`: a harness's own
 * settings by dotted key and its variables (a secret by reference), saved as defaults for all
 * machines, one machine, or one provider on one machine; the most specific wins.
 */
describe('harness settings', () => {
  it('dotted keys open into the file\'s objects; a later object merges, anything else replaces', () => {
    expect(nestSettings({ 'permissions.defaultMode': 'plan', 'permissions.allow': ['Bash(ls)'], model: 'opus', 'hooks.Stop': [{ hooks: [] }] })).toEqual({
      permissions: { defaultMode: 'plan', allow: ['Bash(ls)'] },
      model: 'opus',
      hooks: { Stop: [{ hooks: [] }] },
    });
    expect(nestSettings({ sandbox: { network: { allowLocalBinding: true } }, 'sandbox.enabled': true })).toEqual({ sandbox: { network: { allowLocalBinding: true }, enabled: true } });
    expect(nestSettings(undefined)).toEqual({});
  });

  it('a variable is its value or a secret read where it runs; a secret that is not there is named, never a value', () => {
    const store: Record<string, string> = { gw: 'sk-made-up' };
    expect(runEnvValues({ A: 'x', B: { secret: 'gw' } }, (n) => store[n])).toEqual({ ok: true, env: { A: 'x', B: 'sk-made-up' } });
    expect(runEnvValues({ B: { secret: 'none' } }, (n) => store[n])).toEqual({ ok: false, missing: 'none', variable: 'B' });
    expect(runEnvValues({ B: { secret: 'gw' } })).toEqual({ ok: false, missing: 'gw', variable: 'B' });
    expect(runEnvValues({ B: { secret: 'gw' } }, () => { throw new Error('dir'); })).toMatchObject({ ok: false });
  });

  it('the shapes: settings by dotted key, variables by name, a secret by its store name; an executor takes them in run #session.create.settings', () => {
    expect(Value.Check(SessionCreateArgs, { settings: { 'permissions.defaultMode': 'plan', hooks: {} }, env: { ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_API_KEY: { secret: 'gw-key' } } })).toBe(true);
    expect(Value.Check(SessionCreateArgs, { settings: { 'bad key': 1 } })).toBe(false);
    expect(Value.Check(SessionCreateArgs, { env: { 'BAD-NAME': 'x' } })).toBe(false);
    expect(Value.Check(SessionCreateArgs, { env: { A: { secret: '../x' } } })).toBe(false);
    expect(Value.Check(SessionCreateArgs, { env: { A: { secret: 'ok', other: 1 } } })).toBe(false);
    expect(Value.Check(RunSpec, { harness: 'cc', model: 'm', profile: 'p', settings: { model: 'x' }, env: { A: 'b' } })).toBe(true);
    expect(EXEC_RUN_FIELDS).toEqual(expect.arrayContaining(['settings', 'env']));
    expect(execRefusedField({ op: 'open', run: { harness: 'h', model: '', profile: 'p', settings: {}, env: {} } })).toBeUndefined();
  });

  it('saved at three scopes, the most specific winning key by key; removing one lets the layer above apply; empty places are pruned #settings.defaults', () => {
    let d: SettingsDefaults = {};
    const set = (a: Parameters<typeof setDefault>[1]) => {
      const r = setDefault(d, a);
      if (!r.ok) throw new Error(r.message);
      d = r.defaults;
    };
    set({ scope: {}, kind: 'claude-code', in: 'settings', key: 'permissions.defaultMode', value: 'acceptEdits' });
    set({ scope: {}, kind: 'claude-code', in: 'settings', key: 'model', value: 'opus' });
    set({ scope: { machine: 'box-a' }, kind: 'claude-code', in: 'settings', key: 'permissions.defaultMode', value: 'plan' });
    set({ scope: { machine: 'box-a', provider: 'endpoint:gw' }, kind: 'claude-code', in: 'env', key: 'ANTHROPIC_API_KEY', value: { secret: 'gw-key' } });
    set({ scope: { machine: 'box-a' }, kind: 'claude-code', in: 'effort', key: 'effort', value: 'high' });
    expect(mergeLayers(defaultLayers(d, 'claude-code', 'box-a', 'endpoint:gw'))).toEqual({ settings: { 'permissions.defaultMode': 'plan', model: 'opus' }, env: { ANTHROPIC_API_KEY: { secret: 'gw-key' } }, effort: 'high' });
    expect(mergeLayers(defaultLayers(d, 'claude-code', 'box-b', 'endpoint:gw'))).toEqual({ settings: { 'permissions.defaultMode': 'acceptEdits', model: 'opus' } });
    expect(mergeLayers(defaultLayers(d, 'codex', 'box-a', undefined))).toEqual({});
    // The session's own over all of them.
    expect(mergeLayers([...defaultLayers(d, 'claude-code', 'box-a', 'home:cc'), { settings: { model: 'sonnet' } }]).settings).toEqual({ 'permissions.defaultMode': 'plan', model: 'sonnet' });
    // Reset to the layer above.
    set({ scope: { machine: 'box-a' }, kind: 'claude-code', in: 'settings', key: 'permissions.defaultMode' });
    expect(mergeLayers(defaultLayers(d, 'claude-code', 'box-a', undefined)).settings).toEqual({ 'permissions.defaultMode': 'acceptEdits', model: 'opus' });
    set({ scope: { machine: 'box-a' }, kind: 'claude-code', in: 'effort', key: 'effort' });
    set({ scope: { machine: 'box-a', provider: 'endpoint:gw' }, kind: 'claude-code', in: 'env', key: 'ANTHROPIC_API_KEY' });
    expect(d).toEqual({ all: { 'claude-code': { settings: { 'permissions.defaultMode': 'acceptEdits', model: 'opus' } } } });
  });

  it('refuses a provider without its machine, keys of another shape, and a variable that is neither a string nor a secret', () => {
    expect(setDefault({}, { scope: { provider: 'login' }, kind: 'codex', in: 'settings', key: 'model', value: 'x' })).toMatchObject({ ok: false });
    expect(setDefault({}, { scope: {}, kind: 'codex', in: 'settings', key: 'a b', value: 'x' })).toMatchObject({ ok: false });
    expect(setDefault({}, { scope: {}, kind: 'codex', in: 'env', key: 'A', value: 3 })).toMatchObject({ ok: false });
    expect(setDefault({}, { scope: {}, kind: 'codex', in: 'env', key: 'A', value: { secret: 'a', x: 1 } })).toMatchObject({ ok: false });
    expect(setDefault({}, { scope: {}, kind: 'codex', in: 'effort', key: 'effort', value: '' })).toMatchObject({ ok: false });
  });
});
