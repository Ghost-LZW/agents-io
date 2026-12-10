import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { PaneHerdr } from '../src/pane/herdr.js';
import { answerQuery, paneCheck, placeCheck, shortenHome } from '../src/query.js';
import { setup } from './helpers.js';

/*
 * The host's queries (feature `query`, docs/design/session-placement §2.3): `place.check` runs the
 * checks an `open` runs, before the host writes a session: the directory (`cwd_refused` with its
 * reason and the path as sent), then the instance (`harness_unknown` with the kinds it drives);
 * the directory answered with this machine's home shortened (PL-1); an unknown op `unsupported`.
 */

async function config(extra: Record<string, unknown> = {}) {
  const s = setup('ws://127.0.0.1:1/executor', extra);
  return { ...s, cfg: await loadConfig(s.configPath) };
}

describe('place.check', () => {
  it('the directory first, with the reason it is refused; then the instance, named or the first of a kind; the answer\'s directory as checked #PL-1', async () => {
    const { cfg, work, base } = await config();
    mkdirSync(join(work, 'app'));
    writeFileSync(join(work, 'file'), 'x');
    expect(placeCheck({ cwd: join(work, 'app'), kind: 'bridge' }, cfg)).toEqual({ ok: true, value: { cwd: join(work, 'app'), target: 'fake', kind: 'bridge' } });
    expect(placeCheck({}, cfg)).toEqual({ ok: true, value: { cwd: work } });
    const no = (args: Record<string, unknown>) => {
      const r = placeCheck(args, cfg);
      return r.ok ? undefined : r.error;
    };
    expect(no({ cwd: '/etc', target: 'nope' })).toMatchObject({ code: 'cwd_refused', retryable: false, detail: { reason: 'outside_roots', path: '/etc' } });
    expect(no({ cwd: join(work, 'missing') })).toMatchObject({ code: 'cwd_refused', detail: { reason: 'missing', path: join(work, 'missing') } });
    expect(no({ cwd: join(work, 'file') })).toMatchObject({ code: 'cwd_refused', detail: { reason: 'not_a_directory' } });
    expect(no({ cwd: 'rel' })).toMatchObject({ code: 'cwd_refused', detail: { reason: 'not_absolute' } });
    expect(no({ target: 'nope' })).toMatchObject({ code: 'harness_unknown', detail: { harness: 'nope', kinds: ['bridge'] } });
    expect(no({ kind: 'codex' })).toMatchObject({ code: 'harness_unknown', detail: { kinds: ['bridge'] } });
    expect(no({ target: 'fake', kind: 'codex' })).toMatchObject({ code: 'harness_unknown' });
    expect(base).toBeTruthy();
  });

  it('answers a q with a qr of the same qid; an op it does not know is unsupported', async () => {
    const { cfg } = await config();
    expect(await answerQuery({ t: 'q', qid: 'q_1', op: 'place.check', args: {} }, cfg)).toMatchObject({ t: 'qr', qid: 'q_1', ok: true });
    expect(await answerQuery({ t: 'q', qid: 'q_2', op: 'past.list', args: {} }, cfg)).toMatchObject({ t: 'qr', qid: 'q_2', ok: false, error: { code: 'unsupported' } });
  });

  it('the home is shortened to ~, never a path under it #PL-1', () => {
    expect(shortenHome(homedir())).toBe('~');
    expect(shortenHome(join(homedir(), 'src', 'app'))).toBe('~/src/app');
    expect(shortenHome('/srv/x')).toBe('/srv/x');
    expect(shortenHome('/home/someone-else/x', '/home/someone')).toBe('/home/someone-else/x');
  });

  it('paneCheck accepts codex and agy-flavored acp, and refuses generic stdio acp servers', async () => {
    const { cfg } = await config({
      harnesses: {
        codex: { use: 'codex', executable: '/opt/stub/codex' },
        agy: { use: 'acp', command: '/opt/stub/agy', args: ['acp'] },
        stdioAcp: { use: 'acp', command: '/opt/stub/claude-agent-acp', args: [] },
        fake: { use: 'bridge', command: process.execPath, args: [] },
      },
    });
    const herdrUp = new PaneHerdr({
      exec: async () => ({
        ok: true,
        stdout: JSON.stringify({ sessions: [{ name: 'default', default: true, running: true }] }),
      }),
    });
    expect(await paneCheck({}, 'codex', cfg, herdrUp, 'codex')).toEqual({ ok: true, value: { state: 'ready', server: 'default' } });
    expect(await paneCheck({}, 'acp', cfg, herdrUp, 'agy')).toEqual({ ok: true, value: { state: 'ready', server: 'default' } });
    expect(await paneCheck({}, 'acp', cfg, herdrUp, 'stdioAcp')).toMatchObject({
      ok: false,
      error: { code: 'pane_unsupported', detail: { reason: 'kind', kind: 'acp' } },
    });
    expect(await paneCheck({}, 'bridge', cfg, herdrUp, 'fake')).toMatchObject({
      ok: false,
      error: { code: 'pane_unsupported', detail: { reason: 'kind', kind: 'bridge' } },
    });
  });

  it('resolves a catalog harness name to an ACP instance of that explicit flavor, lists flavors in refusals, and never matches an unflavored ACP instance by name', async () => {
    const { cfg, work } = await config({
      harnesses: {
        claude: { use: 'claude-code', executable: '/opt/stub/claude' },
        codex: { use: 'codex', executable: '/opt/stub/codex' },
        agy: { use: 'acp', command: '/opt/stub/agy', args: ['acp'], flavor: 'agy' },
        plainAcp: { use: 'acp', command: '/opt/stub/plain-acp', args: [] },
      },
    });
    // Kind matches continue to work as before.
    expect(placeCheck({ cwd: work, kind: 'claude-code' }, cfg)).toEqual({ ok: true, value: { cwd: work, target: 'claude', kind: 'claude-code' } });
    expect(placeCheck({ cwd: work, kind: 'codex' }, cfg)).toEqual({ ok: true, value: { cwd: work, target: 'codex', kind: 'codex' } });
    expect(placeCheck({ cwd: work, kind: 'acp' }, cfg)).toEqual({ ok: true, value: { cwd: work, target: 'agy', kind: 'acp' } });

    // Explicit ACP flavor resolves both without target and with target.
    expect(placeCheck({ cwd: work, kind: 'agy' }, cfg)).toEqual({ ok: true, value: { cwd: work, target: 'agy', kind: 'acp' } });
    expect(placeCheck({ cwd: work, target: 'agy', kind: 'agy' }, cfg)).toEqual({ ok: true, value: { cwd: work, target: 'agy', kind: 'acp' } });
    expect(placeCheck({ cwd: work, target: 'plainAcp', kind: 'agy' }, cfg)).toMatchObject({
      ok: false,
      error: { code: 'harness_unknown', detail: { harness: 'plainAcp', kinds: ['claude-code', 'codex', 'acp'], flavors: ['agy'] } },
    });

    // Unknown kind/flavor refusal lists both driven kinds and explicit ACP flavors.
    const missing = placeCheck({ cwd: work, kind: 'unknown-flavor' }, cfg);
    expect(missing).toMatchObject({
      ok: false,
      error: {
        code: 'harness_unknown',
        message: expect.stringContaining('claude-code, codex, acp (flavors: agy)'),
        detail: { kinds: ['claude-code', 'codex', 'acp'], flavors: ['agy'] },
      },
    });

    // An ACP instance with a different instance name still matches by its explicit flavor.
    const { cfg: renamedCfg, work: renamedWork } = await config({
      harnesses: {
        'custom-acp': { use: 'acp', command: '/opt/stub/agy', args: ['acp'], flavor: 'agy' },
      },
    });
    expect(placeCheck({ cwd: renamedWork, kind: 'agy' }, renamedCfg)).toEqual({
      ok: true,
      value: { cwd: renamedWork, target: 'custom-acp', kind: 'acp' },
    });

    // An ACP instance with NO flavor (even when named "agy") is never matched by a flavor name.
    const { cfg: unflavoredCfg, work: unflavoredWork } = await config({
      harnesses: {
        agy: { use: 'acp', command: '/opt/stub/agy', args: ['acp'] },
      },
    });
    const refused = placeCheck({ cwd: unflavoredWork, kind: 'agy' }, unflavoredCfg);
    expect(refused).toMatchObject({
      ok: false,
      error: {
        code: 'harness_unknown',
        message: "no driven agy harness in this machine's executor config (it drives acp)",
        detail: { kinds: ['acp'] },
      },
    });
    expect(!refused.ok && refused.error.detail).not.toHaveProperty('flavors');
  });
});
