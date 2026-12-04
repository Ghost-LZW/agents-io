import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { root, tmp } from './helpers.js';

/*
 * scripts/install-exec.sh (the release's install.sh) against a release on disk whose "binary" is a
 * shell script that prints how it was started. The real binary runs in CI (executor-binary job).
 */

const INSTALLER = join(root, 'scripts', 'install-exec.sh');
const TARGETS = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64'];
const SYS_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const hasXz = spawnSync('xz', ['--version'], { stdio: 'ignore' }).status === 0;

/** A release directory: every target's archive holding a fake aio-exec of `version`, and SHA256SUMS. */
function release(version: string, o: { corrupt?: boolean } = {}): string {
  const dir = tmp('aio-release-');
  const stage = join(dir, 'stage');
  mkdirSync(stage);
  // As the real one, it answers `aio --help` with the launcher's help (install.sh recognises its own aio by it).
  writeFileSync(
    join(stage, 'aio-exec'),
    `#!/bin/sh\n# ${version}\nif [ "$(basename "$0")" = aio ] && [ "$1" = --help ]; then echo 'aio: this machine has only the executor'; exit 0; fi\n` +
      `printf '%s|%s|%s|%s\\n' "${version}" "$(basename "$0")" "$*" "\${AIO_EXEC_PROG:-}"\n`,
  );
  chmodSync(join(stage, 'aio-exec'), 0o755);
  const sums: string[] = [];
  for (const t of TARGETS) {
    for (const [ext, flag] of [['tar.gz', '-czf'], ...(hasXz ? [['tar.xz', '-cJf']] : [])] as const) {
      const name = `aio-exec-${t}.${ext}`;
      const r = spawnSync('tar', ['-C', stage, flag, join(dir, name), 'aio-exec']);
      expect(r.status).toBe(0);
      const hash = createHash('sha256').update(readFileSync(join(dir, name))).digest('hex');
      sums.push(`${o.corrupt ? '0'.repeat(64) : hash}  ${name}`);
    }
  }
  writeFileSync(join(dir, 'SHA256SUMS'), sums.join('\n') + '\n');
  return dir;
}

function install(rel: string, home: string, args: string[], path = SYS_PATH) {
  return spawnSync('sh', [INSTALLER, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    env: { HOME: home, PATH: path, AIO_EXEC_BASE_URL: pathToFileURL(rel).href },
  });
}

describe('install.sh', () => {
  it('installs aio-exec and an aio link, joins through aio exec, and installs again in place', () => {
    const home = tmp('aio-home-');
    const bin = join(home, '.local', 'bin');
    const first = install(release('v1'), home, ['join', 'http://host.example:7443/join#t']);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toBe('v1|aio|exec join http://host.example:7443/join#t|\n');
    expect(first.stderr).toContain(`made ${join(bin, 'aio')}`);
    expect(first.stderr).toContain('is not on PATH');
    expect(statSync(join(bin, 'aio')).ino).toBe(statSync(join(bin, 'aio-exec')).ino);

    // Again, with a newer release and bin on PATH: replaced, the link follows, nothing else said about it.
    const again = install(release('v2'), home, [], `${bin}:${SYS_PATH}`);
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).toBe('');
    expect(again.stderr).not.toContain('not on PATH');
    expect(again.stderr).not.toContain('made ');
    expect(readFileSync(join(bin, 'aio-exec'), 'utf8')).toContain('# v2');
    expect(statSync(join(bin, 'aio')).ino).toBe(statSync(join(bin, 'aio-exec')).ino);
  });

  it('an update stopped before the aio link moved: the next run still takes the old aio as its own', () => {
    const home = tmp('aio-home-');
    const bin = join(home, '.local', 'bin');
    expect(install(release('v1'), home, []).status).toBe(0);
    // What an interrupted update leaves: aio-exec is v2, aio is still the v1 file.
    const v2 = join(release('v2'), 'stage', 'aio-exec');
    copyFileSync(v2, join(bin, '.next'));
    renameSync(join(bin, '.next'), join(bin, 'aio-exec'));
    expect(readFileSync(join(bin, 'aio'), 'utf8')).toContain('# v1');
    const r = install(release('v2'), home, ['join', 'L']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).not.toContain('another program');
    expect(r.stdout).toBe('v2|aio|exec join L|\n');
    expect(statSync(join(bin, 'aio')).ino).toBe(statSync(join(bin, 'aio-exec')).ino);
  });

  it('leaves another program named aio in the install directory alone', () => {
    const home = tmp('aio-home-');
    const bin = join(home, '.local', 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'aio'), '#!/bin/sh\necho daemon\n');
    chmodSync(join(bin, 'aio'), 0o755);
    const r = install(release('v1'), home, []);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain(`${join(bin, 'aio')} is another program: left as is`);
    expect(readFileSync(join(bin, 'aio'), 'utf8')).toContain('echo daemon');
  });

  it('leaves another aio on PATH alone and joins through aio-exec, named aio exec', () => {
    const home = tmp('aio-home-');
    const daemon = tmp('aio-daemon-');
    writeFileSync(join(daemon, 'aio'), '#!/bin/sh\necho daemon\n');
    chmodSync(join(daemon, 'aio'), 0o755);
    const r = install(release('v1'), home, ['join', 'L'], `${daemon}:${SYS_PATH}`);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe('v1|aio-exec|join L|aio exec\n');
    expect(r.stderr).toContain(`an aio is already on PATH (${join(daemon, 'aio')})`);
    expect(existsSync(join(home, '.local', 'bin', 'aio'))).toBe(false);
  });

  it('refuses a download whose sha256 is not the release\'s, and bad arguments', () => {
    const home = tmp('aio-home-');
    const bad = install(release('v1', { corrupt: true }), home, []);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/sha256 [0-9a-f]{64}, the release says 0{64}; not installed/);
    expect(existsSync(join(home, '.local', 'bin', 'aio-exec'))).toBe(false);
    expect(install(release('v1'), home, ['run']).status).toBe(2);
    expect(install(release('v1'), home, ['join']).status).toBe(2);
  });

  it('recognises its own aio by the text the launcher\'s help really prints', () => {
    const phrase = /grep -q '([^']+)'/.exec(readFileSync(INSTALLER, 'utf8'))?.[1];
    expect(phrase).toBe('this machine has only the executor');
    expect(readFileSync(join(root, 'packages', 'executor', 'src', 'main.ts'), 'utf8')).toMatch(/AIO_LAUNCHER_HELP = `aio: this machine has only the executor/);
  });

  it('the unreleased template needs AIO_EXEC_BASE_URL', () => {
    const r = spawnSync('sh', [INSTALLER], { encoding: 'utf8', env: { HOME: tmp('aio-home-'), PATH: SYS_PATH } });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('unreleased install.sh');
  });
});
