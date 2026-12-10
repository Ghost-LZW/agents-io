import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { processSessionFilesDir, resetSessionFiles, sessionFileName, sweepProcessSessionFiles, type HarnessEvent } from '@agents-io/protocol';
import { ClaudeCodeHarness, CREDENTIAL_HELPERS, settingsOverlayRefused } from '../src/index.js';
import { fakeQueryFn } from './fake-query.js';

/*
 * A resolved model's settings file laid over the instance's own Claude Code settings (feature
 * `models`, HOSTS §4.24, INVARIANTS PL-2 and PL-8): the instance's settings (a file, an object or
 * none) keep everything but their env, the catalog's routing env goes over it, the resolution's unset
 * variables are emptied in it (hiding the lower settings layers' too), and a catalog that routes the
 * model elsewhere empties every credential helper; the result is a private session file (0600 in a
 * 0700 directory), the CLI's flag-layer settings, removed when the session ends. Keys here are made up.
 */

/** Every credential helper emptied (a catalog that routes the model elsewhere). */
const helpers = Object.fromEntries(CREDENTIAL_HELPERS.map((h) => [h, '']));

const dirs: string[] = [];
const tmp = (p = 'aio-overlay-') => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const run = { harness: 'claude-code', model: 'haiku', profile: 'bypass' };

function world() {
  const root = tmp();
  const sessionFiles = join(root, 'session-files');
  const key = `made-up-key-${randomUUID()}`;
  const catalog = join(root, 'catalog-route.json');
  writeFileSync(catalog, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gateway.example.test', ANTHROPIC_AUTH_TOKEN: key } }));
  const ownFile = join(root, 'owner-settings.json');
  const own = {
    permissions: { allow: ['Bash(git status)'], deny: ['Bash(rm:*)'] },
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/opt/made-up/hook' }] }] },
    apiKeyHelper: '/opt/made-up/key-helper',
    env: { KEEP_ME: '1', ANTHROPIC_BASE_URL: 'https://owner.example.test', ANTHROPIC_API_KEY: 'made-up-owner-key' },
  };
  writeFileSync(ownFile, JSON.stringify(own));
  return { root, sessionFiles, key, catalog, ownFile, own };
}

async function open(settings: string | Record<string, unknown> | undefined, w: ReturnType<typeof world>, o: { isolated?: boolean; dir?: string | null; unset?: string[]; sources?: [] } = {}) {
  const fq = fakeQueryFn();
  const h = new ClaudeCodeHarness({
    query: fq.fn,
    claudePath: '/usr/local/bin/claude',
    sdkVersion: '0.3.291',
    cliVersion: async () => '2.1.291',
    ...(settings !== undefined ? { settings } : {}),
    ...(o.dir === null ? {} : { sessionFiles: o.dir ?? w.sessionFiles }),
    ...(o.sources ? { settingSources: o.sources } : {}),
  });
  const s = await h.open({ sessionKey: 's:one', generation: 1, cwd: '/tmp/x', run, launchArgs: ['--settings', w.catalog], unsetEnv: o.unset ?? ['ANTHROPIC_API_KEY'], ...(o.isolated ? { isolatedPosture: true } : {}) });
  return { h, s, q: fq.last() };
}

const drain = async (events: AsyncIterable<HarnessEvent>) => {
  const seen: HarnessEvent[] = [];
  for await (const e of events) seen.push(e);
  return seen;
};

describe('claude-code: a resolved model\'s settings overlay', () => {
  it('over the instance\'s own settings file: its permissions and hooks kept exactly, the catalog\'s env over its env, the unset variable and its key helper emptied; a 0600 file in a 0700 directory, removed at close #PL-2 #PL-8', async () => {
    const w = world();
    const { s, q } = await open(w.ownFile, w);
    const path = q.options.settings as string;
    expect(typeof path).toBe('string');
    expect(path.startsWith(w.sessionFiles + '/')).toBe(true);
    expect(path).not.toContain(w.key);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(w.sessionFiles).mode & 0o777).toBe(0o700);
    const written = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    expect(written).toEqual({
      permissions: w.own.permissions,
      hooks: w.own.hooks,
      ...helpers,
      env: { KEEP_ME: '1', ANTHROPIC_API_KEY: '', ANTHROPIC_BASE_URL: 'https://gateway.example.test', ANTHROPIC_AUTH_TOKEN: w.key },
    });
    // The owner's own file is untouched.
    expect(JSON.parse(readFileSync(w.ownFile, 'utf8'))).toEqual(w.own);
    const events = drain(s.events);
    await s.close('done');
    expect(readdirSync(w.sessionFiles)).toEqual([]);
    expect(JSON.stringify(await events)).not.toContain(w.key);
  });

  it('over an object, and in the isolated posture (the routing alone): a file too, never inline JSON; removed when the CLI ends by itself #PL-2 #PL-8', async () => {
    const w = world();
    const a = await open({ env: { KEEP_ME: '2' }, permissions: { deny: ['WebFetch'] } }, w);
    const pa = a.q.options.settings as string;
    expect(typeof pa).toBe('string');
    expect(JSON.parse(readFileSync(pa, 'utf8'))).toEqual({ env: { KEEP_ME: '2', ANTHROPIC_API_KEY: '', ANTHROPIC_BASE_URL: 'https://gateway.example.test', ANTHROPIC_AUTH_TOKEN: w.key }, permissions: { deny: ['WebFetch'] }, ...helpers });
    const b = await open(w.ownFile, w, { isolated: true });
    const pb = b.q.options.settings as string;
    expect(JSON.parse(readFileSync(pb, 'utf8'))).toEqual({ env: { ANTHROPIC_API_KEY: '', ANTHROPIC_BASE_URL: 'https://gateway.example.test', ANTHROPIC_AUTH_TOKEN: w.key }, ...helpers });
    expect(b.q.options.settingSources).toEqual([]);
    expect(readdirSync(w.sessionFiles).sort()).toEqual([pa, pb].map((p) => p.slice(w.sessionFiles.length + 1)).sort());
    // The CLI dies: its session's file goes with it.
    const ended = drain(a.s.events);
    a.q.crash();
    await ended;
    expect(readdirSync(w.sessionFiles)).toEqual([pb.slice(w.sessionFiles.length + 1)]);
    await b.s.close('done');
    expect(readdirSync(w.sessionFiles)).toEqual([]);
  });

  it('what cannot be done is refused model_unavailable, asked first (modelLaunchRefused) and again at the open, naming no value; nothing is written #PL-2 #PL-8', async () => {
    const w = world();
    const unreadable = join(w.root, 'missing.json');
    const notObject = join(w.root, 'array.json');
    writeFileSync(notObject, JSON.stringify(['made-up']));
    const launch = { launchArgs: ['--settings', w.catalog] };
    for (const own of [unreadable, notObject]) {
      const h = new ClaudeCodeHarness({ settings: own, sessionFiles: w.sessionFiles, sdkVersion: '0.3.291', cliVersion: async () => '2.1.291', query: fakeQueryFn().fn, claudePath: '/usr/local/bin/claude' });
      const why = h.modelLaunchRefused(launch);
      expect(why).toMatch(/own settings file/);
      const e = await open(own, w).catch((x: unknown) => x as Error & { code?: string });
      expect(e).toMatchObject({ code: 'model_unavailable', detail: { reason: 'settings_overlay' } });
      expect(`${why} ${(e as Error).message}`).not.toContain(w.key);
      expect(`${why} ${(e as Error).message}`).not.toContain('made-up');
    }
    // No session files directory: refused (it would have to go on the command line or nowhere).
    expect(settingsOverlayRefused(w.ownFile, launch.launchArgs, undefined)).toMatch(/session files directory/);
    await expect(open(w.ownFile, w, { dir: null })).rejects.toMatchObject({ code: 'model_unavailable' });
    // Nor with no instance settings while the CLI loads the user, project and local settings: an unset variable or a helper there could not be hidden.
    expect(settingsOverlayRefused(undefined, launch.launchArgs, undefined)).toMatch(/session files directory/);
    await expect(open(undefined, w, { dir: null, unset: [] })).rejects.toMatchObject({ code: 'model_unavailable' });
    // Nothing to lay it over and no lower settings layer: the catalog's file itself, as before.
    const bare = await open(undefined, w, { dir: null, unset: [], sources: [] });
    expect(bare.q.options.settings).toBe(w.catalog);
    await bare.s.close('done');
    expect(settingsOverlayRefused(undefined, launch.launchArgs, undefined, false)).toBeUndefined();
    // Without a resolved settings file nothing is asked of the instance's settings.
    expect(settingsOverlayRefused(unreadable, ['--model', 'x'], undefined)).toBeUndefined();
    expect(settingsOverlayRefused(w.ownFile, launch.launchArgs, w.sessionFiles)).toBeUndefined();
    expect(() => readdirSync(w.sessionFiles)).toThrow();
  });

  it('options.sdk.settings, which wins over the instance\'s settings, is the overlay\'s base, and the overlay goes over it #PL-2 #PL-8', async () => {
    const w = world();
    const fq = fakeQueryFn();
    const h = new ClaudeCodeHarness({ query: fq.fn, claudePath: '/usr/local/bin/claude', sdkVersion: '0.3.291', cliVersion: async () => '2.1.291', settings: w.ownFile, sessionFiles: w.sessionFiles });
    const s = await h.open({ sessionKey: 's:two', generation: 1, cwd: '/tmp/x', run, launchArgs: ['--settings', w.catalog], options: { sdk: { settings: { permissions: { deny: ['WebSearch'] } } } } });
    const path = fq.last().options.settings as string;
    expect(path.startsWith(w.sessionFiles + '/')).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ permissions: { deny: ['WebSearch'] }, env: { ANTHROPIC_BASE_URL: 'https://gateway.example.test', ANTHROPIC_AUTH_TOKEN: w.key }, ...helpers });
    await s.close('done');
    expect(readdirSync(w.sessionFiles)).toEqual([]);
    // The create's check reads the same base as the open: the instance's options' settings, when they set them.
    const launch = { launchArgs: ['--settings', w.catalog] };
    const broken = join(w.root, 'broken.json');
    writeFileSync(broken, '{ not json');
    expect(h.modelLaunchRefused({ ...launch, options: { sdk: { settings: broken } } })).toMatch(/own settings file/);
    const brokenOwn = new ClaudeCodeHarness({ query: fq.fn, claudePath: '/usr/local/bin/claude', sdkVersion: '0.3.291', cliVersion: async () => '2.1.291', settings: broken, sessionFiles: w.sessionFiles });
    expect(brokenOwn.modelLaunchRefused(launch)).toMatch(/own settings file/);
    expect(brokenOwn.modelLaunchRefused({ ...launch, options: { sdk: { settings: w.ownFile } } })).toBeUndefined();
  });

  it('instance settings given as inline JSON (as the CLI\'s --settings takes them) are parsed, not read as a path; a catalog that only chooses the model keeps the person\'s key helper; two sessions on one instance have their own files #PL-2 #PL-8', async () => {
    const w = world();
    const inline = JSON.stringify({ permissions: { allow: ['Read'] }, apiKeyHelper: '/opt/made-up/key-helper', env: { KEEP_ME: '3' } });
    const fq = fakeQueryFn();
    const h = new ClaudeCodeHarness({ query: fq.fn, claudePath: '/usr/local/bin/claude', sdkVersion: '0.3.291', cliVersion: async () => '2.1.291', settings: inline, sessionFiles: w.sessionFiles });
    expect(h.modelLaunchRefused({ launchArgs: ['--settings', w.catalog] })).toBeUndefined();
    expect(h.modelLaunchRefused({ launchArgs: ['--settings', w.catalog], options: { sdk: { settings: '{ not json' } } })).toMatch(/inline JSON/);
    const a = await h.open({ sessionKey: 's:one', generation: 1, cwd: '/tmp/x', run, launchArgs: ['--settings', w.catalog] });
    const pa = fq.last().options.settings as string;
    expect(JSON.parse(readFileSync(pa, 'utf8'))).toEqual({ permissions: { allow: ['Read'] }, ...helpers, env: { KEEP_ME: '3', ANTHROPIC_BASE_URL: 'https://gateway.example.test', ANTHROPIC_AUTH_TOKEN: w.key } });
    // Only the model chosen (the instance's own endpoint and sign-in): its helper stays.
    const modelOnly = join(w.root, 'model-only.json');
    writeFileSync(modelOnly, JSON.stringify({ env: { ANTHROPIC_MODEL: 'made-up-model', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'made-up-small' } }));
    const b = await h.open({ sessionKey: 's:one', generation: 2, cwd: '/tmp/x', run, launchArgs: ['--settings', modelOnly] });
    const pb = fq.last().options.settings as string;
    expect(JSON.parse(readFileSync(pb, 'utf8'))).toEqual({ permissions: { allow: ['Read'] }, apiKeyHelper: '/opt/made-up/key-helper', env: { KEEP_ME: '3', ANTHROPIC_MODEL: 'made-up-model', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'made-up-small' } });
    // Same instance, same session key, two opens: two files; one closing leaves the other's.
    expect(pa).not.toBe(pb);
    expect(readdirSync(w.sessionFiles).sort()).toEqual([pa, pb].map((p) => p.slice(w.sessionFiles.length + 1)).sort());
    await a.close('done');
    expect(readdirSync(w.sessionFiles)).toEqual([pb.slice(w.sessionFiles.length + 1)]);
    await b.close('done');
    expect(readdirSync(w.sessionFiles)).toEqual([]);
  });

  it('the host empties its session files directory at start (0700), and a name never carries more than safe characters #PL-2 #PL-8', () => {
    const root = tmp();
    const dir = join(root, 'session-files');
    expect(resetSessionFiles(dir)).toBe(0);
    writeFileSync(join(dir, sessionFileName('claude-code', 's:stale/../x')), '{"env":{"K":"made-up"}}', { mode: 0o600 });
    writeFileSync(join(dir, 'other.json'), '{}');
    expect(readdirSync(dir)).toHaveLength(2);
    expect(readdirSync(dir).every((n) => /^[A-Za-z0-9._~-]+$/.test(n))).toBe(true);
    expect(resetSessionFiles(dir)).toBe(2);
    expect(readdirSync(dir)).toEqual([]);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it('a daemon writes under its own pid and sweeps the others\': at start a dead process\'s, its own pid\'s and stray entries, a live one\'s kept; once listening, every other #PL-2', () => {
    const root = join(tmp(), 'session-files');
    const live = process.ppid; // a live process that is not this one
    const dead = 4_000_000; // above any pid this machine hands out
    const make = (name: string) => {
      mkdirSync(join(root, name), { recursive: true });
      writeFileSync(join(root, name, 'claude-code~s~0.json'), '{"env":{"K":"made-up"}}', { mode: 0o600 });
    };
    expect(processSessionFilesDir(root)).toBe(join(root, String(process.pid)));
    for (const n of [String(process.pid), String(live), String(dead), 'stray']) make(n);
    expect(sweepProcessSessionFiles(root, 'start')).toBe(3);
    expect(readdirSync(root)).toEqual([String(live)]);
    expect(statSync(root).mode & 0o777).toBe(0o700);
    make(String(process.pid));
    expect(sweepProcessSessionFiles(root, 'listening')).toBe(1);
    expect(readdirSync(root)).toEqual([String(process.pid)]);
    expect(readdirSync(join(root, String(process.pid)))).toEqual(['claude-code~s~0.json']);
  });

  it('the session\'s own roles\' models (run.aliases): in the CLI\'s env and over every settings layer\'s env, with or without a catalog file; only model choice; none without a directory to write to #session.create.aliases #HS-2', async () => {
    const w = world();
    const aliases = { subagent: 'claude-haiku-made-up', opus: 'claude-opus-made-up', sonnet: 'claude-sonnet-made-up' };
    // With the catalog's file: its routing, then the roles.
    const fq = fakeQueryFn();
    const h = new ClaudeCodeHarness({ query: fq.fn, claudePath: '/usr/local/bin/claude', sdkVersion: '0.3.291', cliVersion: async () => '2.1.291', settings: w.ownFile, sessionFiles: w.sessionFiles });
    const a = await h.open({ sessionKey: 's:roles', generation: 1, cwd: '/tmp/x', run: { ...run, aliases }, launchArgs: ['--settings', w.catalog], unsetEnv: ['ANTHROPIC_API_KEY'] });
    const qa = fq.last();
    expect(qa.options.env).toMatchObject({ CLAUDE_CODE_SUBAGENT_MODEL: 'claude-haiku-made-up', ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-made-up', ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-made-up' });
    const wa = JSON.parse(readFileSync(qa.options.settings as string, 'utf8')) as { env: Record<string, string> };
    expect(wa.env).toMatchObject({ ANTHROPIC_BASE_URL: 'https://gateway.example.test', CLAUDE_CODE_SUBAGENT_MODEL: 'claude-haiku-made-up', ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-made-up' });
    await a.close('done');
    // Without one (the instance's own sign-in): an overlay all the same, the person's settings kept, the roles over their env.
    const ownWithRole = { permissions: { deny: ['WebFetch'] }, env: { KEEP_ME: '3', ANTHROPIC_DEFAULT_OPUS_MODEL: 'the-person-s-own' } };
    const h2 = new ClaudeCodeHarness({ query: fq.fn, claudePath: '/usr/local/bin/claude', sdkVersion: '0.3.291', cliVersion: async () => '2.1.291', settings: ownWithRole, sessionFiles: w.sessionFiles });
    const b = await h2.open({ sessionKey: 's:roles2', generation: 1, cwd: '/tmp/x', run: { ...run, aliases: { opus: 'claude-opus-made-up', bad_role: 'x', haiku: 'a\nb' } } });
    const qb = fq.last();
    const pb = qb.options.settings as string;
    expect(pb.startsWith(w.sessionFiles + '/')).toBe(true);
    expect(JSON.parse(readFileSync(pb, 'utf8'))).toEqual({ permissions: { deny: ['WebFetch'] }, env: { KEEP_ME: '3', ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-made-up' } });
    expect(qb.options.env).not.toHaveProperty('ANTHROPIC_DEFAULT_HAIKU_MODEL');
    await b.close('done');
    expect(readdirSync(w.sessionFiles)).toEqual([]);
    // No roles, no catalog file: the instance's settings as they are, no file.
    const c = await h2.open({ sessionKey: 's:roles3', generation: 1, cwd: '/tmp/x', run });
    expect(fq.last().options.settings).toEqual(ownWithRole);
    await c.close('done');
    // No directory: the roles go by the process's environment alone.
    const h3 = new ClaudeCodeHarness({ query: fq.fn, claudePath: '/usr/local/bin/claude', sdkVersion: '0.3.291', cliVersion: async () => '2.1.291', settings: ownWithRole });
    const d = await h3.open({ sessionKey: 's:roles4', generation: 1, cwd: '/tmp/x', run: { ...run, aliases: { opus: 'claude-opus-made-up' } } });
    expect(fq.last().options.settings).toEqual(ownWithRole);
    expect(fq.last().options.env).toMatchObject({ ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-made-up' });
    await d.close('done');
  });
});
