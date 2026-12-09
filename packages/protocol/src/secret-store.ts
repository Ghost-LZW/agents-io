import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  type Stats,
  unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { writePrivateFile } from './keyfile.js';

/*
 * Machine-local named-secret store (`0700` directory, `0600` files) and CLI helper (`set`, `list`,
 * `rm`). Composes `writePrivateFile` from `keyfile.ts` for atomic `O_CREAT|O_EXCL` temp-rename
 * writes, while enforcing stricter directory and read checks (`lstatSync` before `mkdirSync`,
 * current-UID ownership, `O_NOFOLLOW` + `fstatSync` on every read).
 */

export const SECRET_NAME_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$';
const SECRET_NAME_RE = new RegExp(SECRET_NAME_PATTERN);

export const MAX_SECRET_BYTES = 16_384;

export type SecretStoreProblem =
  | 'invalid_name'
  | 'invalid_value'
  | 'not_found'
  | 'symlink'
  | 'dir_owner'
  | 'dir_mode'
  | 'not_dir'
  | 'owner'
  | 'mode'
  | 'not_file'
  | 'too_large'
  | 'io';

export class SecretStoreError extends Error {
  override name = 'SecretStoreError';
  constructor(
    message: string,
    readonly problem: SecretStoreProblem,
  ) {
    super(message);
  }
}

export function isValidSecretName(name: string): boolean {
  if (!name || name === '.' || name === '..' || name.endsWith('.tmp')) return false;
  return SECRET_NAME_RE.test(name);
}

export function assertSecretName(name: string): void {
  if (!isValidSecretName(name)) {
    throw new SecretStoreError(
      `invalid secret name "${name.slice(0, 64)}": must match ${SECRET_NAME_PATTERN} and not end with .tmp`,
      'invalid_name',
    );
  }
}

function errnoCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : undefined;
}

function expandHomePath(p: string, home: string): string {
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(home, p.slice(2));
  return p;
}

export interface ResolveSecretsDirOptions {
  dir?: string;
  env?: Readonly<Record<string, string | undefined>>;
  fallbackDir?: string;
  stateDir?: string;
  dataDir?: string;
  homeDir?: string;
}

/**
 * Deterministic secret store directory resolution:
 * `--dir` > `$AIO_SECRETS_DIR` > caller fallback (`fallbackDir` / `<stateDir>/secrets` /
 * `<dataDir>/secrets`) > `~/.agents-io/aio/secrets`.
 */
export function resolveSecretsDir(opts: ResolveSecretsDirOptions = {}): string {
  const home = opts.homeDir ?? homedir();
  const env = opts.env ?? process.env;
  const rawDir = opts.dir?.trim();
  if (rawDir) return resolve(expandHomePath(rawDir, home));
  const envDir = env.AIO_SECRETS_DIR?.trim();
  if (envDir) return resolve(expandHomePath(envDir, home));
  if (opts.fallbackDir?.trim()) return resolve(expandHomePath(opts.fallbackDir.trim(), home));
  if (opts.stateDir?.trim()) return join(resolve(expandHomePath(opts.stateDir.trim(), home)), 'secrets');
  if (opts.dataDir?.trim()) return join(resolve(expandHomePath(opts.dataDir.trim(), home)), 'secrets');
  return join(home, '.agents-io', 'aio', 'secrets');
}

function checkPrivateDirStat(dir: string, st: Stats): void {
  if (st.isSymbolicLink()) {
    throw new SecretStoreError(`secrets directory ${dir} must not be a symlink`, 'symlink');
  }
  if (!st.isDirectory()) {
    throw new SecretStoreError(`secrets path ${dir} is not a directory`, 'not_dir');
  }
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) {
    throw new SecretStoreError(`secrets directory ${dir} is owned by uid ${st.uid}, expected ${uid}`, 'dir_owner');
  }
  if ((st.mode & 0o077) !== 0) {
    throw new SecretStoreError(
      `secrets directory ${dir} has mode ${(st.mode & 0o777).toString(8)}, expected 0700 or stricter`,
      'dir_mode',
    );
  }
}

/**
 * Verify that `dir` is a private owner-only `0700` real directory (creating it if absent).
 * Checks `lstatSync` BEFORE `mkdirSync` so a pre-existing symlink is never traversed or created through.
 */
export function assertPrivateSecretsDir(dir: string): void {
  let pre: Stats | undefined;
  try {
    pre = lstatSync(dir);
    if (pre.isSymbolicLink()) {
      throw new SecretStoreError(`secrets directory ${dir} must not be a symlink`, 'symlink');
    }
    if (!pre.isDirectory()) {
      throw new SecretStoreError(`secrets path ${dir} is not a directory`, 'not_dir');
    }
  } catch (err) {
    if (err instanceof SecretStoreError) throw err;
    if (errnoCode(err) !== 'ENOENT') {
      throw new SecretStoreError(`cannot stat secrets directory ${dir}: ${(err as Error).message}`, 'io');
    }
  }

  if (!pre) {
    const parent = dirname(dir);
    if (parent && parent !== dir) {
      mkdirSync(parent, { recursive: true, mode: 0o700 });
    }
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (err) {
      if (errnoCode(err) !== 'EEXIST') {
        throw new SecretStoreError(`cannot create secrets directory ${dir}: ${(err as Error).message}`, 'io');
      }
    }
  }

  let post: Stats;
  try {
    post = lstatSync(dir);
  } catch (err) {
    throw new SecretStoreError(`cannot stat secrets directory ${dir}: ${(err as Error).message}`, 'io');
  }
  if (post.isSymbolicLink()) {
    throw new SecretStoreError(`secrets directory ${dir} must not be a symlink`, 'symlink');
  }
  if (!post.isDirectory()) {
    throw new SecretStoreError(`secrets path ${dir} is not a directory`, 'not_dir');
  }
  const uid = process.getuid?.();
  if (uid !== undefined && post.uid !== uid) {
    throw new SecretStoreError(`secrets directory ${dir} is owned by uid ${post.uid}, expected ${uid}`, 'dir_owner');
  }
  if (!pre && (post.mode & 0o777) !== 0o700) {
    chmodSync(dir, 0o700);
    try {
      post = lstatSync(dir);
    } catch (err) {
      throw new SecretStoreError(`cannot stat secrets directory ${dir}: ${(err as Error).message}`, 'io');
    }
  }
  checkPrivateDirStat(dir, post);
}

/** Strip at most one trailing `\r\n` or `\n`; reject empty, `> 16_384` bytes, or embedded `\r`/`\n`/`\0`. */
function normalizeSecretValue(raw: string, name: string): string {
  let v = raw;
  if (v.endsWith('\r\n')) v = v.slice(0, -2);
  else if (v.endsWith('\n')) v = v.slice(0, -1);
  if (v.length === 0) {
    throw new SecretStoreError(`secret "${name}" must not be empty`, 'invalid_value');
  }
  if (/[\r\n\0]/.test(v)) {
    throw new SecretStoreError(`secret "${name}" must not contain CR, LF, or NUL`, 'invalid_value');
  }
  if (Buffer.byteLength(v, 'utf8') > MAX_SECRET_BYTES) {
    throw new SecretStoreError(`secret "${name}" exceeds ${MAX_SECRET_BYTES} bytes`, 'too_large');
  }
  return v;
}

export class SecretStore {
  readonly dir: string;

  constructor(dir: string = resolveSecretsDir()) {
    this.dir = resolve(dir);
  }

  private secretPath(name: string): string {
    assertSecretName(name);
    return join(this.dir, name);
  }

  private checkExistingDir(): boolean {
    let st: Stats;
    try {
      st = lstatSync(this.dir);
    } catch (err) {
      if (errnoCode(err) === 'ENOENT') return false;
      throw new SecretStoreError(`cannot stat secrets directory ${this.dir}: ${(err as Error).message}`, 'io');
    }
    checkPrivateDirStat(this.dir, st);
    return true;
  }

  set(name: string, value: string): void {
    const target = this.secretPath(name);
    const normalized = normalizeSecretValue(value, name);
    assertPrivateSecretsDir(this.dir);

    try {
      const st = lstatSync(target);
      if (st.isSymbolicLink()) {
        throw new SecretStoreError(`secret "${name}" target must not be a symlink`, 'symlink');
      }
      if (!st.isFile()) {
        throw new SecretStoreError(`secret "${name}" target is not a regular file`, 'not_file');
      }
    } catch (err) {
      if (err instanceof SecretStoreError) throw err;
      if (errnoCode(err) !== 'ENOENT') {
        throw new SecretStoreError(`cannot inspect secret "${name}": ${(err as Error).message}`, 'io');
      }
    }

    writePrivateFile(target, normalized);
  }

  get(name: string): string {
    const target = this.secretPath(name);
    if (!this.checkExistingDir()) {
      throw new SecretStoreError(`secret "${name}" not found`, 'not_found');
    }

    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    let fd: number | undefined;
    try {
      try {
        fd = openSync(target, flags);
      } catch (err) {
        const code = errnoCode(err);
        if (code === 'ENOENT') throw new SecretStoreError(`secret "${name}" not found`, 'not_found');
        if (code === 'ELOOP') throw new SecretStoreError(`secret "${name}" must not be a symlink`, 'symlink');
        throw new SecretStoreError(`cannot open secret "${name}": ${code ?? 'error'}`, 'io');
      }

      const st = fstatSync(fd);
      if (!st.isFile()) {
        throw new SecretStoreError(`secret "${name}" is not a regular file`, 'not_file');
      }
      const uid = process.getuid?.();
      if (uid !== undefined && st.uid !== uid) {
        throw new SecretStoreError(`secret "${name}" is owned by uid ${st.uid}, expected ${uid}`, 'owner');
      }
      if ((st.mode & 0o077) !== 0) {
        throw new SecretStoreError(
          `secret "${name}" is accessible to other users (mode ${(st.mode & 0o777).toString(8)})`,
          'mode',
        );
      }
      if (st.size > MAX_SECRET_BYTES) {
        throw new SecretStoreError(`secret "${name}" exceeds ${MAX_SECRET_BYTES} bytes`, 'too_large');
      }

      const buf = Buffer.allocUnsafe(MAX_SECRET_BYTES + 1);
      let total = 0;
      while (total < buf.length) {
        const bytesRead = readSync(fd, buf, total, buf.length - total, total);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      if (total > MAX_SECRET_BYTES) {
        throw new SecretStoreError(`secret "${name}" exceeds ${MAX_SECRET_BYTES} bytes`, 'too_large');
      }
      return normalizeSecretValue(buf.subarray(0, total).toString('utf8'), name);
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore close errors
        }
      }
    }
  }

  list(): string[] {
    if (!this.checkExistingDir()) return [];
    const entries = readdirSync(this.dir);
    const names: string[] = [];
    for (const entry of entries) {
      if (!isValidSecretName(entry)) continue;
      const full = join(this.dir, entry);
      try {
        const st = lstatSync(full);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        names.push(entry);
      } catch {
        // skip unreadable or concurrently removed entry
      }
    }
    return names.sort();
  }

  rm(name: string): boolean {
    const target = this.secretPath(name);
    if (!this.checkExistingDir()) return false;
    try {
      const st = lstatSync(target);
      if (st.isSymbolicLink()) {
        throw new SecretStoreError(`secret "${name}" must not be a symlink`, 'symlink');
      }
      if (!st.isFile()) {
        throw new SecretStoreError(`secret "${name}" is not a regular file`, 'not_file');
      }
    } catch (err) {
      if (err instanceof SecretStoreError) throw err;
      if (errnoCode(err) === 'ENOENT') return false;
      throw new SecretStoreError(`cannot stat secret "${name}": ${(err as Error).message}`, 'io');
    }
    try {
      unlinkSync(target);
      return true;
    } catch (err) {
      if (errnoCode(err) === 'ENOENT') return false;
      throw new SecretStoreError(`cannot remove secret "${name}": ${(err as Error).message}`, 'io');
    }
  }
}

export interface SecretCliStreamIn {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  resume?(): unknown;
  pause?(): unknown;
}

export interface SecretCliStreamOut {
  write(chunk: string): unknown;
}

export interface RunSecretCliOptions {
  dir?: string;
  fallbackDir?: string;
  stateDir?: string;
  dataDir?: string;
  homeDir?: string;
  env?: Readonly<Record<string, string | undefined>>;
  stdin?: SecretCliStreamIn;
  stdout?: SecretCliStreamOut;
  stderr?: SecretCliStreamOut;
}

interface ParsedSecretCliArgs {
  subcommand?: string;
  positional: string[];
  dir?: string;
  json: boolean;
  help: boolean;
  error?: string;
}

function parseSecretCliArgs(argv: readonly string[]): ParsedSecretCliArgs {
  const positional: string[] = [];
  let dir: string | undefined;
  let json = false;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--json') {
      json = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--dir') {
      const val = argv[i + 1];
      if (!val || val.startsWith('-')) return { positional, json, help, error: '--dir requires a path' };
      dir = val;
      i += 1;
    } else if (arg.startsWith('--dir=')) {
      const val = arg.slice('--dir='.length);
      if (!val) return { positional, json, help, error: '--dir requires a path' };
      dir = val;
    } else if (arg.startsWith('-')) {
      return { positional, json, help, error: `unknown option ${arg}` };
    } else {
      positional.push(arg);
    }
  }
  const [subcommand, ...rest] = positional;
  return { subcommand, positional: rest, dir, json, help };
}

function removeStreamListener(stream: SecretCliStreamIn, event: string, fn: (...args: unknown[]) => void): void {
  if (typeof stream.off === 'function') stream.off(event, fn);
  else if (typeof stream.removeListener === 'function') stream.removeListener(event, fn);
}

type StdinReadResult = { ok: true; value: string } | { ok: false; exitCode: number; message?: string };

async function readSecretFromStdin(
  stdin: SecretCliStreamIn,
  stderr: SecretCliStreamOut,
  name: string,
): Promise<StdinReadResult> {
  if (!stdin.isTTY) {
    return new Promise<StdinReadResult>((resolveResult) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;
      const done = (res: StdinReadResult) => {
        if (settled) return;
        settled = true;
        removeStreamListener(stdin, 'data', onData);
        removeStreamListener(stdin, 'end', onEnd);
        removeStreamListener(stdin, 'error', onError);
        stdin.pause?.();
        resolveResult(res);
      };
      const onData = (chunk: unknown) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
        total += buf.length;
        if (total > MAX_SECRET_BYTES + 2) {
          done({ ok: false, exitCode: 1, message: `secret "${name}" exceeds ${MAX_SECRET_BYTES} bytes` });
          return;
        }
        chunks.push(buf);
      };
      const onEnd = () => {
        done({ ok: true, value: Buffer.concat(chunks).toString('utf8') });
      };
      const onError = (err: unknown) => {
        done({ ok: false, exitCode: 1, message: `failed reading stdin: ${(err as Error).message}` });
      };
      stdin.on('data', onData);
      stdin.on('end', onEnd);
      stdin.on('error', onError);
      stdin.resume?.();
    });
  }

  stderr.write(`Enter secret "${name}": `);
  const canRaw = typeof stdin.setRawMode === 'function';

  return new Promise<StdinReadResult>((resolveResult) => {
    const decoder = new StringDecoder('utf8');
    const chars: string[] = [];
    let byteCount = 0;
    let settled = false;
    let rawEnabled = false;

    const cleanup = () => {
      removeStreamListener(stdin, 'data', onData);
      removeStreamListener(stdin, 'end', onEnd);
      removeStreamListener(stdin, 'error', onError);
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      if (canRaw && rawEnabled) {
        try {
          stdin.setRawMode!(false);
        } catch {
          // best effort
        }
      }
      stdin.pause?.();
    };

    const finish = (res: StdinReadResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      stderr.write('\n');
      resolveResult(res);
    };

    const onSignal = () => {
      finish({ ok: false, exitCode: 130 });
    };

    const appendChar = (ch: string): boolean => {
      const len = Buffer.byteLength(ch, 'utf8');
      if (byteCount + len > MAX_SECRET_BYTES) {
        finish({ ok: false, exitCode: 1, message: `secret "${name}" exceeds ${MAX_SECRET_BYTES} bytes` });
        return false;
      }
      chars.push(ch);
      byteCount += len;
      return true;
    };

    const popChar = () => {
      const removed = chars.pop();
      if (removed !== undefined) byteCount -= Buffer.byteLength(removed, 'utf8');
    };

    const processText = (text: string): boolean => {
      for (const ch of text) {
        if (ch === '\x03') {
          finish({ ok: false, exitCode: 130 });
          return true;
        }
        if (ch === '\x04' || ch === '\r' || ch === '\n') {
          const rest = decoder.end();
          for (const r of rest) {
            if (r.charCodeAt(0) >= 0x20 && r !== '\x7f') {
              if (!appendChar(r)) return true;
            }
          }
          finish({ ok: true, value: chars.join('') });
          return true;
        }
        if (ch === '\x7f' || ch === '\b') {
          popChar();
          continue;
        }
        if (ch.charCodeAt(0) < 0x20) continue;
        if (!appendChar(ch)) return true;
      }
      return false;
    };

    const onData = (chunk: unknown) => {
      const str =
        typeof chunk === 'string'
          ? chunk
          : Buffer.isBuffer(chunk)
            ? decoder.write(chunk)
            : decoder.write(Buffer.from(String(chunk), 'utf8'));
      processText(str);
    };

    const onEnd = () => {
      const tail = decoder.end();
      if (tail && processText(tail)) return;
      finish({ ok: true, value: chars.join('') });
    };

    const onError = (err: unknown) => {
      finish({ ok: false, exitCode: 1, message: `failed reading stdin: ${(err as Error).message}` });
    };

    try {
      if (canRaw) {
        stdin.setRawMode!(true);
        rawEnabled = true;
      }
      process.on('SIGINT', onSignal);
      process.on('SIGTERM', onSignal);
      stdin.on('data', onData);
      stdin.on('end', onEnd);
      stdin.on('error', onError);
      stdin.resume?.();
    } catch (err) {
      if (!settled) {
        settled = true;
        cleanup();
        stderr.write('\n');
        resolveResult({ ok: false, exitCode: 1, message: `failed reading stdin: ${(err as Error).message}` });
      }
    }
  });
}

const SECRET_CLI_USAGE = `usage:
  secret set <name> [--dir <path>] [--json]
  secret list [--dir <path>] [--json]
  secret rm <name> [--dir <path>] [--json]
`;

/**
 * Shared local CLI implementation for `aio secret set|list|rm`.
 * Reads values strictly from stdin (never argv or env) and never outputs secret values.
 */
export async function runSecretCli(argv: readonly string[], opts: RunSecretCliOptions = {}): Promise<number> {
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  const stdin = opts.stdin ?? process.stdin;
  const parsed = parseSecretCliArgs(argv);
  const wantJson = parsed.json || argv.includes('--json');

  const emitError = (message: string, code: number): number => {
    if (wantJson) stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    else stderr.write(`${message}\n`);
    return code;
  };

  if (parsed.error) {
    if (wantJson) stdout.write(`${JSON.stringify({ ok: false, error: parsed.error })}\n`);
    else stderr.write(`${parsed.error}\n${SECRET_CLI_USAGE}`);
    return 2;
  }
  if (parsed.help || !parsed.subcommand) {
    if (!parsed.help && wantJson) {
      stdout.write(`${JSON.stringify({ ok: false, error: 'missing secret subcommand (set, list, rm)' })}\n`);
      return 2;
    }
    stdout.write(SECRET_CLI_USAGE);
    return parsed.help ? 0 : 2;
  }

  const dir = resolveSecretsDir({
    dir: parsed.dir ?? opts.dir,
    env: opts.env,
    fallbackDir: opts.fallbackDir,
    stateDir: opts.stateDir,
    dataDir: opts.dataDir,
    homeDir: opts.homeDir,
  });
  const store = new SecretStore(dir);

  try {
    if (parsed.subcommand === 'set') {
      if (parsed.positional.length !== 1) {
        return emitError(
          parsed.positional.length > 1
            ? 'secret set takes only <name>; provide the secret value on stdin'
            : 'usage: secret set <name> [--dir <path>] [--json]',
          2,
        );
      }
      const name = parsed.positional[0]!;
      assertSecretName(name);
      const read = await readSecretFromStdin(stdin, stderr, name);
      if (!read.ok) {
        if (read.message) return emitError(read.message, read.exitCode);
        if (parsed.json) stdout.write(`${JSON.stringify({ ok: false, error: 'interrupted' })}\n`);
        return read.exitCode;
      }
      store.set(name, read.value);
      if (parsed.json) {
        stdout.write(`${JSON.stringify({ ok: true, dir: store.dir, name, saved: true })}\n`);
      } else {
        stdout.write(`secret "${name}" saved\n`);
      }
      return 0;
    }

    if (parsed.subcommand === 'list') {
      if (parsed.positional.length > 0) {
        return emitError('usage: secret list [--dir <path>] [--json]', 2);
      }
      const secrets = store.list();
      if (parsed.json) {
        stdout.write(`${JSON.stringify({ dir: store.dir, secrets })}\n`);
      } else {
        for (const name of secrets) stdout.write(`${name}\n`);
      }
      return 0;
    }

    if (parsed.subcommand === 'rm') {
      if (parsed.positional.length !== 1) {
        return emitError('usage: secret rm <name> [--dir <path>] [--json]', 2);
      }
      const name = parsed.positional[0]!;
      const removed = store.rm(name);
      if (!removed) {
        const error = `secret "${name}" not found`;
        if (parsed.json) {
          stdout.write(`${JSON.stringify({ ok: false, dir: store.dir, name, removed: false, error })}\n`);
        } else {
          stderr.write(`${error}\n`);
        }
        return 1;
      }
      if (parsed.json) {
        stdout.write(`${JSON.stringify({ ok: true, dir: store.dir, name, removed: true })}\n`);
      } else {
        stdout.write(`secret "${name}" removed\n`);
      }
      return 0;
    }

    if (parsed.json) {
      stdout.write(`${JSON.stringify({ ok: false, error: `unknown secret subcommand "${parsed.subcommand}"` })}\n`);
    } else {
      stderr.write(`unknown secret subcommand "${parsed.subcommand}"\n${SECRET_CLI_USAGE}`);
    }
    return 2;
  } catch (err) {
    return emitError((err as Error).message, 1);
  }
}
