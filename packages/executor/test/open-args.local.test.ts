import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXEC_REFUSED_FIELDS, execCid, type ExecOpenCmd } from '@agents-io/protocol';
import { loadConfig } from '../src/config.js';
import { planOpen, refusedField, resolveCwd } from '../src/open-args.js';
import { bid, run, setup, tmp } from './helpers.js';

const open = (extra: Record<string, unknown> = {}): ExecOpenCmd & Record<string, unknown> => ({
  t: 'cmd',
  cid: execCid.open(bid('a'), 1, 1),
  n: 1,
  op: 'open',
  bid: bid('a'),
  gen: 1,
  he: 1,
  harness: 'fake',
  run,
  ...extra,
});

async function config(extra: Record<string, unknown> = {}) {
  const s = setup('ws://127.0.0.1:1/executor', extra);
  return { ...s, cfg: await loadConfig(s.configPath) };
}

describe('open arguments come from the executor config (host-executor §4.7)', () => {
  it('refuses every field outside the closed lists, naming it #HX-2', async () => {
    const { cfg } = await config();
    const cases: Record<(typeof EXEC_REFUSED_FIELDS)[number], Record<string, unknown>> = {
      env: { env: { A: '1' } },
      mcp: { mcp: { relay: true } },
      'mcp.url': { mcp: { url: 'http://x' } },
      'mcp.token': { mcp: { token: 't' } },
      'options.env': { options: { env: { A: '1' } } },
      'options.profiles': { options: { profiles: {} } },
      'options.sdk': { options: { sdk: {} } },
      'options.mcp*': { options: { mcpServers: {} } },
      'options.bypassModels': { options: { bypassModels: ['x'] } },
    };
    for (const [name, extra] of Object.entries(cases)) {
      const p = planOpen(open(extra), cfg);
      expect(p.ok, name).toBe(false);
      if (p.ok) continue;
      expect(p.error.code).toBe('field_refused');
      const field = Object.keys(extra)[0] === 'options' ? `options.${Object.keys(extra.options as object)[0]}` : Object.keys(extra)[0]!;
      expect(p.error.message).toContain(field);
    }
    // `run` is a closed list too; so is `startTurn`.
    const r = planOpen(open({ run: { ...run, sdk: {} } }), cfg);
    expect(!r.ok && r.error.message).toContain('run.sdk');
    expect(refusedField({ op: 'startTurn', turnId: 't', inputs: [], env: {} }, undefined)?.code).toBe('field_refused');
  });

  it('builds the open from the instance: its own name in run, its options and profiles; the host profile stays a name #HX-2', async () => {
    const { cfg, work } = await config({
      harnesses: { fake: { use: 'bridge', command: 'x', profiles: { careful: { permissionMode: 'default' } }, options: { k: 1 }, run: { effort: 'low' } } },
    });
    const p = planOpen(open({ run: { harness: 'host-side', model: 'm2', profile: 'bypass' }, instructions: 'be brief', disallowedTools: ['Read(/x)'], resume: 'native-1' }), cfg);
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.value.args).toEqual({
      cwd: work,
      run: { harness: 'fake', model: 'm2', effort: 'low', profile: 'bypass' },
      resume: 'native-1',
      instructions: 'be brief',
      disallowedTools: ['Read(/x)'],
      // The bridge kind reads profiles from the open: the instance's go with it; a name it lacks is the adapter's own default.
      options: { k: 1, profiles: { careful: { permissionMode: 'default' } } },
    });
  });

  it("a host's empty model on an instance that sets none runs the harness's own default (its settings file's), never a kind's: Claude Code gets no --model #HX-2", async () => {
    // The person picked a machine's own Claude Code (its settings file says `model`): the host sends no model. It ran
    // `claude --model haiku` before, which wins over the settings file, so another model ran than the one shown.
    const home = tmp();
    const { cfg } = await config({ harnesses: { claude: { use: 'claude-code', executable: process.execPath, configDir: home } } });
    const p = planOpen(open({ harness: 'claude', run: { harness: '@m/claude', model: '', profile: 'bypass' } }), cfg);
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.value.args.run.model).toBe('');
    // An instance's own model, and the host's, still win.
    const own = await config({ harnesses: { claude: { use: 'claude-code', executable: process.execPath, configDir: home, run: { model: 'opus' } } } });
    const q = planOpen(open({ harness: 'claude', run: { harness: '@m/claude', model: '', profile: 'bypass' } }), own.cfg);
    expect(q.ok && q.value.args.run.model).toBe('opus');
    const r = planOpen(open({ harness: 'claude', run: { harness: '@m/claude', model: 'gateway-model-x', profile: 'bypass' } }), own.cfg);
    expect(r.ok && r.value.args.run.model).toBe('gateway-model-x');
  });

  it('names an unknown harness', async () => {
    const { cfg } = await config();
    const p = planOpen(open({ harness: 'nope' }), cfg);
    expect(!p.ok && p.error).toMatchObject({ code: 'harness_unknown', retryable: false });
  });

  it('checks the cwd against cwdRoots, by path and by realpath; a missing one is cwd_missing #HX-2', async () => {
    const { cfg, work } = await config();
    const outside = tmp();
    mkdirSync(join(work, 'proj'));
    expect(resolveCwd(join(work, 'proj'), cfg)).toEqual({ ok: true, value: join(work, 'proj') });
    expect(resolveCwd(undefined, cfg)).toEqual({ ok: true, value: work });

    const refused = resolveCwd(outside, cfg);
    expect(!refused.ok && refused.error.code).toBe('cwd_refused');
    expect(!refused.ok && refused.error.message).toContain(`"${outside}"`);
    expect(!refused.ok && refused.error.message).toContain('outside');

    // A link inside the roots that leads out of them.
    symlinkSync(outside, join(work, 'escape'));
    const escaped = resolveCwd(join(work, 'escape'), cfg);
    expect(!escaped.ok && escaped.error.code).toBe('cwd_refused');

    const missing = resolveCwd(join(work, 'gone'), cfg);
    expect(!missing.ok && missing.error).toMatchObject({ code: 'cwd_missing' });
    expect(!missing.ok && missing.error.message).toContain('does not exist');

    writeFileSync(join(work, 'file'), '');
    const file = resolveCwd(join(work, 'file'), cfg);
    expect(!file.ok && file.error.message).toContain('not a directory');

    if (process.getuid?.() !== 0) {
      mkdirSync(join(work, 'locked'));
      chmodSync(join(work, 'locked'), 0o000);
      const locked = resolveCwd(join(work, 'locked'), cfg);
      expect(!locked.ok && locked.error.code).toBe('cwd_missing');
      chmodSync(join(work, 'locked'), 0o700);
    }

    const relative = resolveCwd('proj', cfg);
    expect(!relative.ok && relative.error.code).toBe('cwd_refused');
  });

  it('the starter roots (`/`) and the home default open anywhere this user can read', async () => {
    const { cfg } = await config({ cwdRoots: ['/'], defaultCwd: '~' });
    expect(resolveCwd(undefined, cfg).ok).toBe(true);
    expect(resolveCwd(tmp(), cfg).ok).toBe(true);
  });
});
