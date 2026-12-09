import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanShellSeedEnv,
  findInPath,
  readLoginShellPathUncached,
  resetLoginShellPathCache,
  resolveExecutable,
  resolveExecutableWithEnv,
  resolveUserShell,
} from '../src/shell-path.js';
import { HerdrClient } from '../src/observe/herdr.js';
import { PaneHerdr } from '../src/pane/herdr.js';

const dirs: string[] = [];
const mkTmp = (prefix: string) => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(d);
  return d;
};

afterEach(() => {
  resetLoginShellPathCache();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('login-shell tool resolution (shell-path)', () => {
  it('finds an executable in login-shell PATH when absent from service PATH, ignoring noisy profile output and stripping service secrets', async () => {
    const home = mkTmp('aio-shellpath-');
    const localBin = join(home, '.local', 'bin');
    mkdirSync(localBin, { recursive: true });
    const fakeHerdr = join(localBin, 'herdr');
    writeFileSync(fakeHerdr, '#!/bin/sh\necho \'{"id":"cli:session:list","result":{"sessions":[{"name":"default","default":true,"running":true}]}}\'\n');
    chmodSync(fakeHerdr, 0o755);

    const leakedFile = join(home, 'leaked.txt');
    // Write a login profile that prints noise to stdout+stderr, checks for leaked secrets, and adds ~/.local/bin to PATH.
    const profileBody = [
      'echo "noisy stdout from profile"',
      'echo "command not found: conda" >&2',
      `if [ -n "$SERVICE_SECRET_TOKEN" ]; then echo "$SERVICE_SECRET_TOKEN" > ${JSON.stringify(leakedFile)}; fi`,
      `export PATH="${localBin}:$PATH"`,
    ].join('\n') + '\n';
    writeFileSync(join(home, '.profile'), profileBody);
    writeFileSync(join(home, '.bash_profile'), profileBody);
    writeFileSync(join(home, '.zprofile'), profileBody);

    const env: NodeJS.ProcessEnv = {
      HOME: home,
      USER: 'testuser',
      LOGNAME: 'testuser',
      SHELL: '/bin/sh',
      PATH: '/usr/bin:/bin',
      SERVICE_SECRET_TOKEN: 'super-secret-value',
    };

    // Clean seed environment strips service credentials.
    const seed = cleanShellSeedEnv('/bin/sh', env);
    expect(seed).toBeDefined();
    expect(seed!.SERVICE_SECRET_TOKEN).toBeUndefined();
    expect(seed!.HOME).toBe(home);
    expect(seed!.PATH).toBe('/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin');

    // Incompatible shells like /usr/sbin/nologin or /bin/false fall back to a standard POSIX shell.
    const fallbackShell = resolveUserShell({ ...env, SHELL: '/bin/false' });
    expect(fallbackShell).toMatch(/\/(zsh|bash|sh)$/);

    // Not in service PATH directly.
    expect(findInPath('herdr', '/usr/bin:/bin')).toBeUndefined();

    // Resolved via real login shell probe over private fd 3.
    const loginPath = await readLoginShellPathUncached({ env, shell: '/bin/sh' });
    expect(loginPath).toBeDefined();
    expect(loginPath).not.toContain('noisy stdout');
    expect(loginPath).not.toContain('conda');
    expect(findInPath('herdr', loginPath)).toBe(fakeHerdr);

    const resolved = await resolveExecutable('herdr', { envPath: '/usr/bin:/bin', env, noCache: true });
    expect(resolved).toBe(fakeHerdr);
    const resolvedWithEnv = await resolveExecutableWithEnv('herdr', { envPath: '/usr/bin:/bin', env, noCache: true });
    expect(resolvedWithEnv?.path).toBe(fakeHerdr);
    expect(resolvedWithEnv?.envPath).toContain(localBin);

    // Explicit path bypasses PATH and shell lookup.
    expect(await resolveExecutable('/custom/path/herdr', { envPath: '', readLoginPath: async () => { throw new Error('must not run'); } })).toBe('/custom/path/herdr');

    // Secret was never exposed to the login shell.
    expect(() => realpathSync(leakedFile)).toThrow();
  });

  it('fails closed on timeout and oversize fd-3 output without hanging', async () => {
    const dir = mkTmp('aio-shellpath-fail-');
    const slowShell = join(dir, 'slow-sh');
    writeFileSync(slowShell, '#!/bin/sh\nsleep 30\n');
    chmodSync(slowShell, 0o755);

    const t0 = Date.now();
    const timed = await readLoginShellPathUncached({
      env: { HOME: dir, USER: 'u', LOGNAME: 'u' },
      shell: slowShell,
      timeoutMs: 150,
    });
    expect(timed).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(2000);

    const bigShell = join(dir, 'big-sh');
    writeFileSync(bigShell, '#!/bin/sh\nhead -c 200000 /dev/zero | tr "\\0" "a" >&3\n');
    chmodSync(bigShell, 0o755);
    const oversize = await readLoginShellPathUncached({
      env: { HOME: dir, USER: 'u', LOGNAME: 'u' },
      shell: bigShell,
      maxBytes: 1024,
    });
    expect(oversize).toBeUndefined();
  });

  it('PaneHerdr and HerdrClient find herdr via login-shell PATH when process.env.PATH omits ~/.local/bin', async () => {
    const home = mkTmp('aio-herdr-login-');
    const localBin = join(home, '.local', 'bin');
    mkdirSync(localBin, { recursive: true });
    const fakeHerdr = join(localBin, 'herdr');
    writeFileSync(
      fakeHerdr,
      `#!/bin/sh
if [ "$1" = "session" ] && [ "$2" = "list" ]; then
  echo '{"id":"cli:session:list","result":{"sessions":[{"name":"default","default":true,"running":true}]}}'
  exit 0
fi
if [ "$1" = "workspace" ] && [ "$2" = "list" ]; then
  echo '{"id":"cli:workspace:list","result":{"workspaces":[{"workspace_id":"w1","label":"demo"}]}}'
  exit 0
fi
echo '{"id":"cli:ok","result":{}}'
`,
    );
    chmodSync(fakeHerdr, 0o755);

    const profile = `export PATH="${localBin}:$PATH"\n`;
    writeFileSync(join(home, '.profile'), profile);
    writeFileSync(join(home, '.bash_profile'), profile);
    writeFileSync(join(home, '.zprofile'), profile);

    const prevPath = process.env.PATH;
    const prevHome = process.env.HOME;
    const prevShell = process.env.SHELL;
    const prevZdotdir = process.env.ZDOTDIR;
    try {
      process.env.PATH = '/usr/bin:/bin';
      process.env.HOME = home;
      process.env.SHELL = '/bin/sh';
      delete process.env.ZDOTDIR;
      resetLoginShellPathCache();

      const paneHerdr = new PaneHerdr();
      expect(await paneHerdr.servers()).toEqual({ state: 'ready', servers: ['default'] });

      const obsHerdr = new HerdrClient();
      const scan = await obsHerdr.scan([], () => []);
      expect(scan.answered).toBe(true);
    } finally {
      process.env.PATH = prevPath;
      process.env.HOME = prevHome;
      process.env.SHELL = prevShell;
      if (prevZdotdir === undefined) delete process.env.ZDOTDIR;
      else process.env.ZDOTDIR = prevZdotdir;
      resetLoginShellPathCache();
    }
  });
});
