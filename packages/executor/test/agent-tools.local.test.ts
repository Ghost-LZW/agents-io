import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import { afterEach, describe, expect, it } from 'vitest';
import { AIO_SKILL_NAME, AIO_SKILL_TEXT, ExecAgentTools, formatAgentTools } from '@agents-io/protocol';
import { keepAgentTools } from '../src/agent-tools.js';
import { AIO_LAUNCHED_AS_ENV, ensureKeeperAioLink } from '../src/aio-link.js';
import { AIO_LAUNCHER_HELP, aioLauncher } from '../src/main.js';
import { loader, root, tmp } from './helpers.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function base(prefix: string): string {
  const d = tmp(prefix);
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

/** A slot `a` whose entry prints how it was started (`AIO_LAUNCHED_AS`, its arguments); `current` -> `a`. */
function makeSlot(slotsDir: string): string {
  const dist = join(slotsDir, 'a', 'packages', 'executor', 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(slotsDir, 'a', 'packages', 'executor', 'package.json'), JSON.stringify({ name: '@agents-io/executor', version: '0.1.0' }) + '\n');
  writeFileSync(
    join(dist, 'main.js'),
    `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ as: process.env.${AIO_LAUNCHED_AS_ENV} ?? null, argv: process.argv.slice(2) }));\n`,
  );
  writeFileSync(
    join(slotsDir, 'a', 'slot.json'),
    JSON.stringify({ version: '0.1.0', schemaVersion: 1, minReaderVersion: 1, source: 'test', stagedAt: Date.now(), entry: 'packages/executor/dist/main.js' }) + '\n',
  );
  symlinkSync('a', join(slotsDir, 'current'));
  return join(slotsDir, 'current', 'packages', 'executor', 'dist', 'main.js');
}

function fakeNodeDir(dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'node'), '#!/bin/sh\n');
  chmodSync(join(dir, 'node'), 0o755);
  return dir;
}

describe('the executor keeps aio for its agents: a launcher on its own runtime, whatever PATH its caller has', () => {
  it('writes a launcher, runs the current slot on the executor runtime with no node on PATH, and keeps it a launcher where node is on PATH too', () => {
    const b = base('aio-launcher-');
    const home = join(b, 'home');
    const binDir = join(b, 'bin');
    const stateDir = join(b, 'state');
    const slotsDir = join(b, 'slots');
    for (const d of [home, binDir, stateDir]) mkdirSync(d, { recursive: true });
    const target = makeSlot(slotsDir);
    const env = { HOME: home, XDG_STATE_HOME: join(b, 'xdg-state'), AIO_EXEC_BIN_DIR: binDir, PATH: binDir };
    const aio = join(binDir, 'aio');

    // The service's PATH has node, the login shell's has none: a launcher (a link would fail by hand).
    const nodeDir = fakeNodeDir(join(b, 'node-bin'));
    const created = ensureKeeperAioLink({ slotsDir, stateDir, env, paths: [`${binDir}${delimiter}${nodeDir}`, binDir] });
    expect(created).toMatchObject({ action: 'created', form: 'launcher', linkPath: aio, target });
    expect(created.message).toContain(`a launcher on ${process.execPath}`);
    expect(lstatSync(aio).isSymbolicLink()).toBe(false);
    expect(lstatSync(aio).mode & 0o777).toBe(0o755);
    const text = readFileSync(aio, 'utf8');
    expect(text.startsWith('#!/bin/sh\n')).toBe(true);
    expect(text).toContain(target);
    expect(text).toContain(process.execPath);

    // It runs with no node anywhere on PATH, names itself, and passes the arguments as they are.
    const run = spawnSync(aio, ["it's", 'a b', '$HOME'], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 20_000 });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ as: aio, argv: ["it's", 'a b', '$HOME'] });

    // Again: nothing to do. Node on every PATH the agents have: still the launcher (another caller, a service with
    // a shorter PATH, may have none). A link an older executor left is made a launcher.
    expect(ensureKeeperAioLink({ slotsDir, stateDir, env, paths: [binDir] })).toMatchObject({ action: 'unchanged', form: 'launcher' });
    expect(ensureKeeperAioLink({ slotsDir, stateDir, env, paths: [`${binDir}${delimiter}${nodeDir}`] })).toMatchObject({ action: 'unchanged', form: 'launcher' });
    rmSync(aio);
    symlinkSync(target, aio);
    expect(ensureKeeperAioLink({ slotsDir, stateDir, env, paths: [`${binDir}${delimiter}${nodeDir}`] })).toMatchObject({ action: 'updated', form: 'launcher' });
    expect(readFileSync(aio, 'utf8')).toBe(text);

    // A script somebody else put there is never taken for ours.
    writeFileSync(aio, '#!/bin/sh\necho mine\n');
    expect(ensureKeeperAioLink({ slotsDir, stateDir, env, paths: [binDir] })).toMatchObject({ action: 'kept_existing' });
    expect(readFileSync(aio, 'utf8')).toBe('#!/bin/sh\necho mine\n');
  });

  it('the program started through a launcher answers as aio, never passes the name on, and names another aio on PATH, not its launcher', () => {
    const b = base('aio-launched-as-');
    const launcherDir = join(b, 'bin');
    const daemonDir = join(b, 'daemon-bin');
    mkdirSync(launcherDir, { recursive: true });
    mkdirSync(daemonDir, { recursive: true });
    for (const f of [join(launcherDir, 'aio'), join(daemonDir, 'aio')]) {
      writeFileSync(f, '#!/bin/sh\n');
      chmodSync(f, 0o755);
    }
    const main = join(root, 'packages', 'executor', 'src', 'main.ts');
    const env = { ...process.env, PATH: `${launcherDir}${delimiter}${daemonDir}${delimiter}${process.env.PATH ?? ''}` };
    const run = (args: string[], extra: Record<string, string> = {}) =>
      spawnSync(process.execPath, [...loader, main, ...args], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 60_000 });

    const help = run(['--help'], { [AIO_LAUNCHED_AS_ENV]: join(launcherDir, 'aio') });
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toContain(AIO_LAUNCHER_HELP.split('\n')[0]!);

    const unknown = run(['bogus'], { [AIO_LAUNCHED_AS_ENV]: join(launcherDir, 'aio') });
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain(`the daemon's aio is ${join(daemonDir, 'aio')}`);

    // Without it, the same program is aio-exec.
    const plain = run(['--help']);
    expect(plain.stdout + plain.stderr).not.toContain(AIO_LAUNCHER_HELP.split('\n')[0]!);
  }, 120_000);
});

describe('the executor keeps the aio skill on its machine at each start and reports it per target', () => {
  it('installs where its harnesses read skills, refuses an edited file and an unsafe directory with why, keeps aio under the keeper, and reports all of it in a hello-sized report', async () => {
    const b = base('aio-agent-tools-');
    const home = join(b, 'home');
    const cfgDir = join(b, 'claude');
    const openDir = join(b, 'open');
    const binDir = join(b, 'bin');
    const stateDir = join(b, 'state');
    const slotsDir = join(b, 'slots');
    for (const d of [home, cfgDir, openDir, binDir, stateDir]) mkdirSync(d, { recursive: true });
    chmodSync(openDir, 0o777);
    const target = makeSlot(slotsDir);
    const configPath = join(b, 'config.json');
    writeFileSync(
      configPath,
      JSON.stringify({ hosts: {}, harnesses: { work: { use: 'claude-code', configDir: cfgDir }, open: { use: 'claude-code', configDir: openDir } } }),
    );
    const env = { HOME: home, XDG_STATE_HOME: join(b, 'xdg-state'), XDG_CONFIG_HOME: join(b, 'xdg-config'), AIO_EXEC_BIN_DIR: binDir, PATH: binDir };
    const shared = join(home, '.agents', 'skills', AIO_SKILL_NAME, 'SKILL.md');
    const own = join(cfgDir, 'skills', AIO_SKILL_NAME, 'SKILL.md');
    const unsafe = join(openDir, 'skills', AIO_SKILL_NAME, 'SKILL.md');
    const logs: string[] = [];
    const log = (level: string, msg: string) => void logs.push(`${level} ${msg}`);
    const keep = () => keepAgentTools({ stateDir, configPath, env, slotsDir, log, readLoginPath: async () => binDir });

    const first = await keep();
    expect(Value.Check(ExecAgentTools, first)).toBe(true);
    expect(first.skill.error).toBeUndefined();
    expect(first.skill.targets).toEqual(
      expect.arrayContaining([
        { path: shared, state: 'installed' },
        { path: own, state: 'installed' },
        expect.objectContaining({ path: unsafe, state: 'unsafe', note: expect.stringContaining('unsafe') }),
      ]),
    );
    expect(readFileSync(own, 'utf8')).toBe(AIO_SKILL_TEXT);
    expect(first.aio).toMatchObject({ action: 'created', form: 'launcher', path: join(binDir, 'aio') });
    expect(readFileSync(join(binDir, 'aio'), 'utf8')).toContain(target);
    expect(logs.some((l) => l.startsWith('info aio skill:') && l.includes(`installed ${own}`))).toBe(true);
    expect(logs.some((l) => l.startsWith('warn aio skill: left') && l.includes(unsafe))).toBe(true);
    // Per harness + profile: each instance's config dir, the shared one, and the harness's own (claude is not installed here).
    expect(first.skill.home).toBe(home);
    expect(first.skill.profiles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ harness: 'shared', configDir: join(home, '.agents'), path: shared, state: 'current' }),
        expect.objectContaining({ harness: 'claude-code', configDir: cfgDir, via: ['instance'], path: own, state: 'current', instances: [{ name: 'work' }] }),
        expect.objectContaining({ harness: 'claude-code', configDir: openDir, state: 'refused', reasonCode: 'unsafe', instances: [{ name: 'open' }] }),
        expect.objectContaining({ harness: 'claude-code', configDir: join(home, '.claude'), via: ['default'], state: 'not_applicable', reasonCode: 'not_installed' }),
      ]),
    );
    expect(formatAgentTools(first)).toMatch(/^aio skill: \d+ harness profiles: 2 current; .*claude-code open \(.*\): refused, unsafe.*; aio: created \(launcher\)$/);

    // The next start (an update, a handover): nothing to do; a copy somebody edited stays as it is.
    writeFileSync(own, `${AIO_SKILL_TEXT}\nmine\n`);
    const second = await keep();
    expect(second.skill.targets).toEqual(
      expect.arrayContaining([
        { path: shared, state: 'unchanged' },
        { path: own, state: 'modified', note: 'left as is' },
      ]),
    );
    expect(readFileSync(own, 'utf8')).toBe(`${AIO_SKILL_TEXT}\nmine\n`);
    expect(second.aio).toMatchObject({ action: 'unchanged', form: 'launcher' });

    // Not under the keeper: the skill only; `aio` is left alone and not reported.
    const bare = await keepAgentTools({ stateDir, configPath, env, readLoginPath: async () => binDir });
    expect(bare.aio).toBeUndefined();
    expect(bare.skill.targets.length).toBeGreaterThan(0);

    // The record is the executor's own (its state directory), so an unusable user state directory changes nothing.
    expect(JSON.parse(readFileSync(join(stateDir, 'agent-tools', 'skills.json'), 'utf8'))).toMatchObject({ [shared]: expect.any(String) });
    const stateHome = join(b, 'bad-state');
    mkdirSync(join(stateHome, 'agents-io'), { recursive: true });
    chmodSync(join(stateHome, 'agents-io'), 0o777);
    const badUserState = await keepAgentTools({ stateDir, configPath, env: { ...env, XDG_STATE_HOME: stateHome }, readLoginPath: async () => binDir });
    expect(badUserState.skill.error).toBeUndefined();
    expect(badUserState.skill.record).toBeUndefined();
    expect(badUserState.skill.targets).toEqual(expect.arrayContaining([{ path: shared, state: 'unchanged' }]));
    expect(Value.Check(ExecAgentTools, badUserState)).toBe(true);
  });

  it.runIf(process.getuid?.() !== 0)('on a machine whose ~/.local/state root owns (an old sudo install) it installs everywhere, keeps the record in its own state directory, and a hand-run aio skill shares it #SK-1', async () => {
    const b = base('aio-agent-tools-root-state-');
    const home = join(b, 'home');
    const stateDir = join(b, 'exec-state');
    for (const d of [home, stateDir]) mkdirSync(d, { recursive: true });
    chmodSync(stateDir, 0o700);
    const configPath = join(b, 'config.json');
    writeFileSync(configPath, JSON.stringify({ hosts: {}, harnesses: {} }));
    // `/usr` stands for the root-owned ~/.local/state: `state parent /usr: not ours`.
    const env = { HOME: home, XDG_STATE_HOME: '/usr', XDG_CONFIG_HOME: join(b, 'xdg-config'), PATH: '/usr/bin:/bin' };
    const shared = join(home, '.agents', 'skills', AIO_SKILL_NAME, 'SKILL.md');
    const record = join(stateDir, 'agent-tools', 'skills.json');
    const logs: string[] = [];

    const r = await keepAgentTools({ stateDir, configPath, env, readLoginPath: async () => undefined, log: (level, msg) => void logs.push(`${level} ${msg}`) });
    expect(r.skill.error).toBeUndefined();
    expect(r.skill.targets).toEqual([{ path: shared, state: 'installed' }]);
    expect(r.skill.record).toBeUndefined();
    expect(JSON.parse(readFileSync(record, 'utf8'))).toEqual({ [shared]: expect.any(String) });
    expect(lstatSync(join(stateDir, 'agent-tools')).mode & 0o777).toBe(0o700);
    expect(r.skill.profiles?.filter((p) => p.state === 'current').map((p) => p.path)).toEqual([shared]);
    expect(formatAgentTools({ ...r, skill: { ...r.skill, profiles: undefined } })).toBe('aio skill: 1 in place');
    expect(logs).toEqual([`info aio skill: installed ${shared}`]);

    // `aio skill` by hand, naming the executor's state directory: the same record (an older copy it wrote is replaced).
    writeFileSync(shared, 'an older aio skill\n');
    writeFileSync(record, JSON.stringify({ [shared]: createHash('sha256').update('an older aio skill\n').digest('hex') }));
    let out = '';
    let err = '';
    const code = await aioLauncher(['skill', 'install', '--state', stateDir, '--config', configPath], env, { out: (s) => void (out += s), err: (s) => void (err += s) });
    expect(code, err).toBe(0);
    expect(out).toBe(`${shared}: updated\n`);
    expect(err).toBe('');
    expect(readFileSync(shared, 'utf8')).toBe(AIO_SKILL_TEXT);

    // Not even its own state directory usable: installed all the same; the report says where the record went and why.
    chmodSync(join(stateDir, 'agent-tools'), 0o777);
    rmSync(shared);
    const noRecord = await keepAgentTools({ stateDir, configPath, env, readLoginPath: async () => undefined });
    expect(noRecord.skill.targets).toEqual([{ path: shared, state: 'installed' }]);
    expect(noRecord.skill.record).toMatchObject({ note: expect.stringContaining('state parent /usr: not ours') });
    expect(noRecord.skill.record?.path).toBe(join(home, '.agents-io', 'skills.json'));
    expect(Value.Check(ExecAgentTools, noRecord)).toBe(true);

    // For a person: a failed target is refused with why, a record kept nowhere is said.
    expect(formatAgentTools({ at: 1, skill: { targets: [{ path: shared, state: 'unchanged' }, { path: '/ro/aio/SKILL.md', state: 'failed', note: 'EACCES' }], record: { note: 'x: not ours' } } })).toBe(
      'aio skill: 1 in place, 1 refused (/ro/aio/SKILL.md: failed, EACCES); record not kept (x: not ours)',
    );
  });
});
