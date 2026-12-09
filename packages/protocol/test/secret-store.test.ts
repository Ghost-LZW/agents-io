import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertPrivateSecretsDir,
  MAX_SECRET_BYTES,
  resolveSecretsDir,
  runSecretCli,
  SecretStore,
  SecretStoreError,
  type SecretCliStreamIn,
} from '../src/index.js';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'aio-secret-store-')));

function secretProblem(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (err) {
    if (err instanceof SecretStoreError) return err.problem;
    throw err;
  }
}

class MockStdin extends EventEmitter implements SecretCliStreamIn {
  isTTY: boolean;
  rawModeHistory: boolean[] = [];
  paused = false;

  constructor(isTTY: boolean) {
    super();
    this.isTTY = isTTY;
  }

  setRawMode(mode: boolean): void {
    this.rawModeHistory.push(mode);
  }

  resume(): void {
    this.paused = false;
  }

  pause(): void {
    this.paused = true;
  }
}

function makeRecorder() {
  let buf = '';
  return {
    stream: {
      write(chunk: string) {
        buf += chunk;
        return true;
      },
    },
    text: () => buf,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('SecretStore & aio secret CLI #CP-1', () => {
  it('creates 0700 directory and 0600 files atomically with no temp files left #CP-1', () => {
    const dir = join(tmp(), 'nested', 'secrets');
    const store = new SecretStore(dir);
    store.set('api_key-1.prod', 'tok_super_secret_123\r\n');

    expect(lstatSync(dir).mode & 0o777).toBe(0o700);
    const file = join(dir, 'api_key-1.prod');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8')).toBe('tok_super_secret_123');
    expect(store.get('api_key-1.prod')).toBe('tok_super_secret_123');
    expect(readdirSync(dir)).toEqual(['api_key-1.prod']);

    // Atomic overwrite rotates immediately on next get().
    store.set('api_key-1.prod', 'tok_rotated_456\n');
    expect(store.get('api_key-1.prod')).toBe('tok_rotated_456');
    expect(readdirSync(dir)).toEqual(['api_key-1.prod']);

    // Revocation removes immediately on next get().
    expect(store.rm('api_key-1.prod')).toBe(true);
    expect(store.rm('api_key-1.prod')).toBe(false);
    expect(secretProblem(() => store.get('api_key-1.prod'))).toBe('not_found');
  });

  it('refuses pre-existing directory symlinks and file symlinks #CP-1', () => {
    const root = tmp();
    const realDir = join(root, 'real');
    mkdirSync(realDir, { mode: 0o700 });
    const dirLink = join(root, 'dir-link');
    symlinkSync(realDir, dirLink);

    expect(secretProblem(() => assertPrivateSecretsDir(dirLink))).toBe('symlink');
    const linkStore = new SecretStore(dirLink);
    expect(secretProblem(() => linkStore.set('k1', 'val'))).toBe('symlink');
    expect(secretProblem(() => linkStore.get('k1'))).toBe('symlink');
    expect(secretProblem(() => linkStore.list())).toBe('symlink');
    expect(secretProblem(() => linkStore.rm('k1'))).toBe('symlink');

    // Dangling directory symlink must also be refused before mkdirSync.
    const danglingDir = join(root, 'dangling-dir');
    symlinkSync(join(root, 'does-not-exist'), danglingDir);
    expect(secretProblem(() => assertPrivateSecretsDir(danglingDir))).toBe('symlink');
    expect(secretProblem(() => new SecretStore(danglingDir).list())).toBe('symlink');

    // File symlink inside valid dir is refused on set, get, and rm.
    const dir = join(root, 'secrets');
    const store = new SecretStore(dir);
    assertPrivateSecretsDir(dir);
    const outside = join(root, 'outside');
    writeFileSync(outside, 'outside-secret', { mode: 0o600 });
    symlinkSync(outside, join(dir, 'symkey'));

    expect(secretProblem(() => store.set('symkey', 'newval'))).toBe('symlink');
    expect(secretProblem(() => store.get('symkey'))).toBe('symlink');
    expect(secretProblem(() => store.rm('symkey'))).toBe('symlink');
    // list() skips symlinks instead of throwing.
    expect(store.list()).toEqual([]);
  });

  it('enforces owner UID and strict 0700/0600 modes on dir and files #CP-1', () => {
    const root = tmp();
    const badDir = join(root, 'bad-dir');
    mkdirSync(badDir, { mode: 0o755 });
    chmodSync(badDir, 0o755);
    expect(secretProblem(() => assertPrivateSecretsDir(badDir))).toBe('dir_mode');

    const groupReadDir = join(root, 'group-read');
    mkdirSync(groupReadDir, { mode: 0o750 });
    chmodSync(groupReadDir, 0o750);
    expect(secretProblem(() => assertPrivateSecretsDir(groupReadDir))).toBe('dir_mode');

    const dir = join(root, 'good-dir');
    const store = new SecretStore(dir);
    store.set('k1', 'secret-val');
    chmodSync(join(dir, 'k1'), 0o640);
    expect(secretProblem(() => store.get('k1'))).toBe('mode');
    chmodSync(join(dir, 'k1'), 0o600);

    // Wrong UID refusal on directory and file.
    const uidSpy = vi.spyOn(process as { getuid: () => number }, 'getuid').mockReturnValue(999_999);
    expect(secretProblem(() => assertPrivateSecretsDir(dir))).toBe('dir_owner');
    uidSpy.mockRestore();
  });

  it('skips *.tmp, symlinks, non-regular entries, and invalid names in list() #CP-1', () => {
    const dir = join(tmp(), 'secrets');
    const store = new SecretStore(dir);
    store.set('zeta', 'v1');
    store.set('alpha', 'v2');
    writeFileSync(join(dir, 'alpha.123.tmp'), 'leftover', { mode: 0o600 });
    writeFileSync(join(dir, '.dotfile'), 'ignored', { mode: 0o600 });
    mkdirSync(join(dir, 'subdir'), { mode: 0o700 });
    symlinkSync(join(dir, 'alpha'), join(dir, 'beta'));

    expect(store.list()).toEqual(['alpha', 'zeta']);
  });

  it('validates secret names and values strictly without leaking values in errors #CP-1', () => {
    const dir = join(tmp(), 'secrets');
    const store = new SecretStore(dir);

    for (const badName of ['', '.', '..', 'foo.tmp', '.leading-dot', '-dash', 'a/b', 'has space', 'a'.repeat(65)]) {
      expect(secretProblem(() => store.set(badName, 'abc'))).toBe('invalid_name');
    }

    const secretMarker = 'SECRET_SHOULD_NEVER_LEAK_12345';
    for (const badVal of ['', '\n', '\r\n', `${secretMarker}\n\n`, `${secretMarker}\rbar`, `${secretMarker}\0bar`]) {
      let caught: Error | undefined;
      try {
        store.set('good', badVal);
      } catch (err) {
        caught = err as Error;
      }
      expect(caught).toBeInstanceOf(SecretStoreError);
      expect(caught?.message).not.toContain(secretMarker);
    }

    const maxVal = 'x'.repeat(MAX_SECRET_BYTES);
    store.set('max_ok', `${maxVal}\n`);
    expect(store.get('max_ok')).toBe(maxVal);

    const tooBig = 'x'.repeat(MAX_SECRET_BYTES + 1);
    let bigErr: Error | undefined;
    try {
      store.set('too_big', tooBig);
    } catch (err) {
      bigErr = err as Error;
    }
    expect(bigErr).toBeInstanceOf(SecretStoreError);
    expect((bigErr as SecretStoreError).problem).toBe('too_large');
    expect(bigErr?.message).not.toContain('xxxx');
  });

  it('resolves secrets dir with precedence --dir > AIO_SECRETS_DIR > fallback > default #CP-1', () => {
    const root = tmp();
    expect(
      resolveSecretsDir({
        dir: join(root, 'cli-dir'),
        env: { AIO_SECRETS_DIR: join(root, 'env-dir') },
        stateDir: join(root, 'state'),
        dataDir: join(root, 'data'),
        homeDir: root,
      }),
    ).toBe(join(root, 'cli-dir'));

    expect(
      resolveSecretsDir({
        env: { AIO_SECRETS_DIR: join(root, 'env-dir') },
        stateDir: join(root, 'state'),
        dataDir: join(root, 'data'),
        homeDir: root,
      }),
    ).toBe(join(root, 'env-dir'));

    expect(
      resolveSecretsDir({
        env: {},
        stateDir: join(root, 'state'),
        dataDir: join(root, 'data'),
        homeDir: root,
      }),
    ).toBe(join(root, 'state', 'secrets'));

    expect(
      resolveSecretsDir({
        env: {},
        dataDir: join(root, 'data'),
        homeDir: root,
      }),
    ).toBe(join(root, 'data', 'secrets'));

    expect(resolveSecretsDir({ env: {}, homeDir: root })).toBe(join(root, '.agents-io', 'aio', 'secrets'));
  });

  it('runs CLI set/list/rm via stdin without ever printing secret values #CP-1', async () => {
    const dir = join(tmp(), 'cli-secrets');
    const secretVal = 'cli_top_secret_token_987';

    // Non-TTY stdin set
    {
      const stdin = new MockStdin(false);
      const stdout = makeRecorder();
      const stderr = makeRecorder();
      const p = runSecretCli(['set', 'svc_tok', '--dir', dir], { stdin, stdout: stdout.stream, stderr: stderr.stream });
      stdin.emit('data', Buffer.from(`${secretVal}\n`));
      stdin.emit('end');
      expect(await p).toBe(0);
      expect(stdout.text()).toBe('secret "svc_tok" saved\n');
      expect(stdout.text()).not.toContain(secretVal);
      expect(stderr.text()).not.toContain(secretVal);
    }

    // TTY set with backspace and paste chunk, restoring raw mode
    {
      const stdin = new MockStdin(true);
      const stdout = makeRecorder();
      const stderr = makeRecorder();
      const p = runSecretCli(['set', 'tty_tok', '--dir', dir], { stdin, stdout: stdout.stream, stderr: stderr.stream });
      stdin.emit('data', Buffer.from('ab'));
      stdin.emit('data', Buffer.from('\x7f')); // Backspace deletes 'b'
      stdin.emit('data', Buffer.from('c\x08')); // Backspace deletes 'c'
      stdin.emit('data', Buffer.from('cd_pasted\r\nignored_after'));
      expect(await p).toBe(0);
      expect(stdin.rawModeHistory).toEqual([true, false]);
      expect(new SecretStore(dir).get('tty_tok')).toBe('acd_pasted');
      expect(stdout.text()).toBe('secret "tty_tok" saved\n');
      expect(stderr.text()).not.toContain('acd_pasted');
    }

    // TTY Ctrl-D (0x04) submits buffered secret
    {
      const stdin = new MockStdin(true);
      const stdout = makeRecorder();
      const stderr = makeRecorder();
      const p = runSecretCli(['set', 'ctrld_tok', '--dir', dir], { stdin, stdout: stdout.stream, stderr: stderr.stream });
      stdin.emit('data', Buffer.from('eof_secret\x04'));
      expect(await p).toBe(0);
      expect(stdin.rawModeHistory).toEqual([true, false]);
      expect(new SecretStore(dir).get('ctrld_tok')).toBe('eof_secret');
    }

    // TTY Ctrl-C (0x03) aborts with exit 130 and restores raw mode
    {
      const stdin = new MockStdin(true);
      const stdout = makeRecorder();
      const stderr = makeRecorder();
      const p = runSecretCli(['set', 'aborted_tok', '--dir', dir], { stdin, stdout: stdout.stream, stderr: stderr.stream });
      stdin.emit('data', Buffer.from('partial\x03'));
      expect(await p).toBe(130);
      expect(stdin.rawModeHistory).toEqual([true, false]);
      expect(secretProblem(() => new SecretStore(dir).get('aborted_tok'))).toBe('not_found');
    }

    // Reject positional secret argument
    {
      const stdout = makeRecorder();
      const stderr = makeRecorder();
      const code = await runSecretCli(['set', 'bad_arg', 'inline-value', '--dir', dir], {
        stdout: stdout.stream,
        stderr: stderr.stream,
      });
      expect(code).toBe(2);
      expect(stderr.text()).not.toContain('inline-value');
    }

    // list & list --json
    {
      const stdout = makeRecorder();
      const stderr = makeRecorder();
      expect(await runSecretCli(['list', '--dir', dir], { stdout: stdout.stream, stderr: stderr.stream })).toBe(0);
      expect(stdout.text()).toBe('ctrld_tok\nsvc_tok\ntty_tok\n');

      const jsonOut = makeRecorder();
      expect(await runSecretCli(['list', '--dir', dir, '--json'], { stdout: jsonOut.stream, stderr: stderr.stream })).toBe(0);
      expect(JSON.parse(jsonOut.text())).toEqual({
        dir,
        secrets: ['ctrld_tok', 'svc_tok', 'tty_tok'],
      });
    }

    // rm & missing rm & disallowed get subcommand
    {
      const stdout = makeRecorder();
      const stderr = makeRecorder();
      expect(await runSecretCli(['rm', 'svc_tok', '--dir', dir], { stdout: stdout.stream, stderr: stderr.stream })).toBe(0);
      expect(stdout.text()).toBe('secret "svc_tok" removed\n');
      expect(await runSecretCli(['rm', 'svc_tok', '--dir', dir], { stdout: stdout.stream, stderr: stderr.stream })).toBe(1);
      expect(await runSecretCli(['get', 'tty_tok', '--dir', dir], { stdout: stdout.stream, stderr: stderr.stream })).toBe(2);
    }

    // set --json & rm --json (success, error, not-found; never leaks secret value)
    {
      const jsonSecret = 'json_secret_value_never_printed';
      const stdin = new MockStdin(false);
      const stdout = makeRecorder();
      const stderr = makeRecorder();
      const p = runSecretCli(['set', 'json_tok', '--dir', dir, '--json'], {
        stdin,
        stdout: stdout.stream,
        stderr: stderr.stream,
      });
      stdin.emit('data', Buffer.from(`${jsonSecret}\n`));
      stdin.emit('end');
      expect(await p).toBe(0);
      expect(stderr.text()).toBe('');
      expect(stdout.text()).not.toContain(jsonSecret);
      expect(JSON.parse(stdout.text())).toEqual({ ok: true, dir, name: 'json_tok', saved: true });

      const badNameOut = makeRecorder();
      const badNameErr = makeRecorder();
      expect(await runSecretCli(['set', 'bad/name', '--dir', dir, '--json'], { stdout: badNameOut.stream, stderr: badNameErr.stream })).toBe(1);
      expect(badNameErr.text()).toBe('');
      expect(JSON.parse(badNameOut.text())).toMatchObject({ ok: false, error: expect.stringContaining('invalid secret name') });

      const missingArgOut = makeRecorder();
      const missingArgErr = makeRecorder();
      expect(await runSecretCli(['set', '--dir', dir, '--json'], { stdout: missingArgOut.stream, stderr: missingArgErr.stream })).toBe(2);
      expect(missingArgErr.text()).toBe('');
      expect(JSON.parse(missingArgOut.text())).toMatchObject({ ok: false, error: expect.any(String) });

      const rmOkOut = makeRecorder();
      const rmOkErr = makeRecorder();
      expect(await runSecretCli(['rm', 'json_tok', '--dir', dir, '--json'], { stdout: rmOkOut.stream, stderr: rmOkErr.stream })).toBe(0);
      expect(rmOkErr.text()).toBe('');
      expect(JSON.parse(rmOkOut.text())).toEqual({ ok: true, dir, name: 'json_tok', removed: true });

      const rmMissOut = makeRecorder();
      const rmMissErr = makeRecorder();
      expect(await runSecretCli(['rm', 'json_tok', '--dir', dir, '--json'], { stdout: rmMissOut.stream, stderr: rmMissErr.stream })).toBe(1);
      expect(rmMissErr.text()).toBe('');
      expect(JSON.parse(rmMissOut.text())).toEqual({
        ok: false,
        dir,
        name: 'json_tok',
        removed: false,
        error: 'secret "json_tok" not found',
      });
    }
  });

  it('does not create dir on read-only operations, never chmods symlinks, and refuses FIFOs without blocking #CP-1', async () => {
    const root = tmp();

    // checkExistingDir must not create missing directory on get/list/rm
    const missingDir = join(root, 'never-created', 'secrets');
    const missingStore = new SecretStore(missingDir);
    expect(missingStore.list()).toEqual([]);
    expect(missingStore.rm('x')).toBe(false);
    expect(secretProblem(() => missingStore.get('x'))).toBe('not_found');
    expect(existsSync(missingDir)).toBe(false);

    // assertPrivateSecretsDir must never chmod a symlink target
    const targetDir = join(root, 'target-755');
    mkdirSync(targetDir, { mode: 0o755 });
    chmodSync(targetDir, 0o755);
    const linkDir = join(root, 'link-dir');
    symlinkSync(targetDir, linkDir);
    expect(secretProblem(() => assertPrivateSecretsDir(linkDir))).toBe('symlink');
    expect(lstatSync(targetDir).mode & 0o777).toBe(0o755);

    // O_NONBLOCK prevents blocking on a FIFO placed at the secret path
    const fifoDir = join(root, 'fifo-dir');
    const fifoStore = new SecretStore(fifoDir);
    assertPrivateSecretsDir(fifoDir);
    const fifoPath = join(fifoDir, 'pipe_tok');
    execFileSync('mkfifo', ['-m', '600', fifoPath]);
    expect(secretProblem(() => fifoStore.get('pipe_tok'))).toBe('not_file');

    // Non-TTY oversized abort pauses stdin; TTY error during setup restores raw mode and pauses
    {
      const stdin = new MockStdin(false);
      const stdout = makeRecorder();
      const stderr = makeRecorder();
      const p = runSecretCli(['set', 'big_tok', '--dir', fifoDir], { stdin, stdout: stdout.stream, stderr: stderr.stream });
      stdin.emit('data', Buffer.alloc(MAX_SECRET_BYTES + 10, 0x61));
      expect(await p).toBe(1);
      expect(stdin.paused).toBe(true);
    }

    {
      const stdin = new MockStdin(true);
      stdin.on = () => {
        throw new Error('listener_attach_failed');
      };
      const stdout = makeRecorder();
      const stderr = makeRecorder();
      const p = runSecretCli(['set', 'err_tok', '--dir', fifoDir], { stdin, stdout: stdout.stream, stderr: stderr.stream });
      expect(await p).toBe(1);
      expect(stdin.rawModeHistory).toEqual([true, false]);
      expect(stdin.paused).toBe(true);
    }
  });
});
