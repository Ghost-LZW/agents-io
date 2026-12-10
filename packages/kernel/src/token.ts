import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { checkPrivateDir, ensurePrivateDir, KeyfileError, readPrivateFile, writePrivateFile } from '@agents-io/protocol/lite';

/*
 * The host token: a fresh secret per daemon start, or the operator's from
 * `host.tokenFile` / `aio serve --token-file` (loadOrCreateTokenFile), copied
 * into a 0600 file next to the socket (`<socket>.token`). A host proves it may
 * speak the host protocol by presenting it in `host.hello`; the CLI's host
 * commands read it from the file.
 */

export const tokenPath = (socketPath: string) => `${socketPath}.token`;

/** The console API URL, written by `aio serve` next to the token file (same 0600 handling). */
export const consoleUrlPath = (socketPath: string) => `${socketPath}.console`;

/** Write atomically, owner-only (the rules of `@agents-io/protocol`'s keyfile helpers). */
export function writeTokenFile(path: string, token: string): void {
  writePrivateFile(path, token + '\n');
}

/** Remove the file only if it still holds our token (another daemon may have replaced it). */
export function removeTokenFile(path: string, token: string): void {
  try {
    if (readFileSync(path, 'utf8').trim() === token) unlinkSync(path);
  } catch {
    // already gone
  }
}

export class TokenError extends Error {
  override name = 'TokenError';
}

/** Read the token; refuses a file others can read or that is not ours. */
export function readTokenFile(path: string): string {
  try {
    return readPrivateFile(path).trim();
  } catch (e) {
    if (!(e instanceof KeyfileError)) throw e;
    throw new TokenError(e.problem === 'missing' ? `no host token at ${path}: is \`aio serve\` running (with this config / --socket)?` : e.message);
  }
}

/** Shortest operator-set token accepted (`host.tokenFile`, `aio serve --token-file`). */
export const MIN_TOKEN_LENGTH = 16;

/**
 * An operator-set host token (`aio serve --token-file <path>` / config
 * `host.tokenFile`): the same token across restarts, so a host can be
 * provisioned with it once. If the file exists it is read (it must be ours,
 * not accessible to group / others, in a directory others cannot write, and
 * hold at least MIN_TOKEN_LENGTH characters); otherwise a fresh token is
 * generated and written there (0600; a missing directory is created 0700).
 * The daemon never removes this file.
 */
export function loadOrCreateTokenFile(path: string): { token: string; created: boolean } {
  const dir = dirname(path);
  if (existsSync(path)) {
    const st = statSync(path);
    if (!st.isFile()) throw new TokenError(`token file ${path} is not a regular file`);
    checkDir(dir);
    const token = readTokenFile(path);
    if (token.length < MIN_TOKEN_LENGTH) throw new TokenError(`token file ${path} holds ${token.length ? 'a token shorter than' : 'no token; at least'} ${MIN_TOKEN_LENGTH} characters${token.length ? '' : ' are needed'}`);
    if (/\s/.test(token)) throw new TokenError(`token file ${path}: the token contains whitespace`);
    return { token, created: false };
  }
  checkDir(dir, true);
  const token = randomBytes(32).toString('hex');
  writeTokenFile(path, token);
  return { token, created: true };
}

/**
 * The token file's directory: ours (or root's) and not writable by group / others,
 * so nobody can swap the file or plant names in it. A sticky shared directory
 * (`/tmp`) is refused too. `create`: a missing directory is created 0700 first.
 */
function checkDir(dir: string, create = false): void {
  try {
    (create ? ensurePrivateDir : checkPrivateDir)(dir, 'token file directory');
  } catch (e) {
    if (e instanceof KeyfileError) throw new TokenError(e.message);
    throw e;
  }
}
