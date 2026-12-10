import { spawnSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import { afterEach, describe, expect, it } from 'vitest';
import { AIO_SKILL_NAME, AIO_SKILL_TEXT, ExecAgentTools, formatAgentTools } from '@agents-io/protocol';
import { keepAgentTools } from '../src/agent-tools.js';
import { AIO_LAUNCHED_AS_ENV, ensureKeeperAioLink } from '../src/aio-link.js';
import { AIO_LAUNCHER_HELP } from '../src/main.js';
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

describe('the executor keeps aio for its agents: a launcher on its own runtime where they have no node', () => {
  it('writes a launcher where no PATH the agents run with has node, runs the current slot on the executor runtime, and turns into a link and back as node comes and goes', () => {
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

    // Again: nothing to do. Node on every PATH: a link, as before. Gone again: the launcher back.
    expect(ensureKeeperAioLink({ slotsDir, stateDir, env, paths: [binDir] })).toMatchObject({ action: 'unchanged', form: 'launcher' });
    const linked = ensureKeeperAioLink({ slotsDir, stateDir, env, paths: [`${binDir}${delimiter}${nodeDir}`] });
    expect(linked).toMatchObject({ action: 'updated', form: 'symlink' });
    expect(readlinkSync(aio)).toBe(target);
    expect(ensureKeeperAioLink({ slotsDir, stateDir, env, paths: [binDir] })).toMatchObject({ action: 'updated', form: 'launcher' });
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
    expect(formatAgentTools(first)).toMatch(/^aio skill: 2 in place, 1 refused \(.*unsafe.*\); aio: created \(launcher\)$/);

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

    // What it could not do is in the report, never thrown: an unusable skills record.
    const stateHome = join(b, 'bad-state');
    mkdirSync(join(stateHome, 'agents-io'), { recursive: true });
    chmodSync(join(stateHome, 'agents-io'), 0o777);
    const failed = await keepAgentTools({ stateDir, configPath, env: { ...env, XDG_STATE_HOME: stateHome } });
    expect(failed.skill.error).toBeTruthy();
    expect(Value.Check(ExecAgentTools, failed)).toBe(true);
  });
});
