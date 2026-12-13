/** Resolve the official ACP registry on the execution machine. Only a chosen tool is installed.
 * See THIRD_PARTY_NOTICES.md for the T3 Code provider package used as a reference. */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { ensurePrivateDir } from '@agents-io/protocol';
import { access, chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Use the executor's network settings for catalog and package bytes. A local dispatcher
 * keeps the proxy out of the daemon's own links and unrelated harness requests. */
export async function withRegistryRequest<T>(env: NodeJS.ProcessEnv, request: typeof fetch | undefined, use: (f: typeof fetch) => Promise<T>): Promise<T> {
  if (request) return use(request);
  const all = env.all_proxy || env.ALL_PROXY || '';
  const httpProxy = env.http_proxy || env.HTTP_PROXY || all;
  const httpsProxy = env.https_proxy || env.HTTPS_PROXY || httpProxy;
  if (!httpProxy && !httpsProxy) return use(fetch);
  const { EnvHttpProxyAgent } = await import('undici');
  const dispatcher = new EnvHttpProxyAgent({ httpProxy, httpsProxy, noProxy: env.no_proxy ?? env.NO_PROXY ?? '' });
  try {
    return await use((input, init) => fetch(input, { ...init, dispatcher } as RequestInit));
  } finally {
    await dispatcher.destroy().catch(() => {});
  }
}
export const registryUrl = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';
export const registryPlatform = (os: string = process.platform, arch: string = process.arch) =>
  (os === 'win32' ? 'windows' : os) + '-' + (arch === 'arm64' ? 'aarch64' : arch === 'x64' ? 'x86_64' : arch);

interface Command { args?: string[]; env?: Record<string, string> }
interface Binary extends Command { archive: string; cmd: string; sha256?: string }
interface Package extends Command { package: string }
export interface RegistryAgent {
  id: string;
  name: string;
  description?: string;
  website?: string;
  repository?: string;
  license?: string;
  version: string;
  distribution: { binary?: Record<string, Binary>; npx?: Package; uvx?: Package };
}
export type Tool = { command: string; args: string[]; env: Record<string, string> };
export class SetupError extends Error {}

export function parseRegistry(raw: unknown): RegistryAgent[] {
  const rows = (raw as { agents?: unknown } | null)?.agents;
  if (!Array.isArray(rows)) throw new SetupError('Invalid ACP registry response.');
  return rows.filter(a => a && typeof a.id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(a.id) &&
    typeof a.name === 'string' && typeof a.version === 'string' && a.distribution && typeof a.distribution === 'object');
}

function source(agent: RegistryAgent) {
  const d = agent.distribution, binary = d.binary?.[registryPlatform()];
  if (binary) return { kind: 'binary' as const, spec: binary };
  if (d.npx?.package) return { kind: 'npx' as const, spec: d.npx };
  if (d.uvx?.package) return { kind: 'uvx' as const, spec: d.uvx };
  return;
}

export function catalogRow(a: RegistryAgent) {
  const s = source(a);
  return { id: a.id, name: a.name, description: a.description, website: a.website, repository: a.repository,
    version: a.version, license: a.license, distribution: s?.kind ?? null, checksum: s?.kind === 'binary' && !!s.spec.sha256 };
}

function local(root: string, file: string) {
  const out = resolve(root, file);
  const rel = relative(root, out);
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) throw new SetupError('Invalid path in the ACP package.');
  return out;
}

async function stageBinary(spec: Binary, stage: string, request: typeof fetch, signal: AbortSignal) {
  const path = local(stage, spec.cmd);
  if (new URL(spec.archive).protocol !== 'https:') throw new SetupError('Invalid registry download URL.');
  const response = await request(spec.archive, { signal });
  if (!response.ok || !response.body) throw new SetupError('Package download failed (HTTP ' + response.status + ').');
  const hash = createHash('sha256');
  const archive = join(stage, '.archive');
  await pipeline(response.body, new Transform({ transform(chunk, _enc, cb) { hash.update(chunk); cb(null, chunk); } }),
    createWriteStream(archive, { flags: 'wx', mode: 0o600 }), { signal });
  if (spec.sha256 && hash.digest('hex') !== spec.sha256.toLowerCase()) throw new SetupError('SHA-256 mismatch. The downloaded package was discarded.');
  const head = Buffer.alloc(512);
  const file = await open(archive, 'r');
  try { await file.read(head); } finally { await file.close(); }
  const zip = head[0] === 0x50 && head[1] === 0x4b;
  const tar = head[0] === 0x1f && head[1] === 0x8b || head.toString('ascii', 0, 3) === 'BZh' || head.toString('ascii', 257, 262) === 'ustar' ||
    head[0] === 0xfd && head[1] === 0x37 || head.readUInt32LE(0) === 0xfd2fb528;
  if (zip || tar) {
    // BSD tar handles both formats. GNU tar needs unzip for ZIPs. Neither gets -P.
    const unzip = zip && process.platform === 'linux';
    try {
      const opts = { cwd: stage, signal, maxBuffer: 16 * 1024 * 1024 };
      const listing = await run(unzip ? 'unzip' : 'tar', unzip ? ['-Z1', archive] : ['-tf', archive], opts);
      for (const name of listing.stdout.split('\n')) {
        if (name && !/^\.\/?$/.test(name)) local(stage, name);
      }
      await run(unzip ? 'unzip' : 'tar', unzip ? ['-qn', archive] : ['-xkf', archive], opts);
    } catch (e) {
      if (e instanceof SetupError) throw e;
      throw new SetupError('Package extraction failed. Check the archive format and tar or unzip on this machine.');
    }
    await rm(archive, { force: true });
  } else {
    await mkdir(dirname(path), { recursive: true });
    await rename(archive, path);
  }
  local(await realpath(stage), await realpath(path));
  if (!(await stat(path)).isFile()) throw new SetupError('The registry command is missing from the package.');
  await chmod(path, 0o755);
  return path;
}

// The Pi registry package is a protocol adapter. Respect a configured or
// system Pi first. Otherwise install its companion CLI in the same private
// stage so it never depends on npm having added .bin to the executor's PATH.
async function needsPi(env: NodeJS.ProcessEnv) {
  if (env.PI_ACP_PI_COMMAND) return false;
  for (const dir of (env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
    const path = join(dir, process.platform === 'win32' ? 'pi.cmd' : 'pi');
    if (await access(path, constants.X_OK).then(() => true, () => false)) return false;
  }
  return true;
}

async function stagePackage(kind: 'npx' | 'uvx', spec: Package, stage: string, env: NodeJS.ProcessEnv, signal: AbortSignal, pi: boolean) {
  const pm = kind === 'npx' ? (process.platform === 'win32' ? 'npm.cmd' : 'npm') : 'uv';
  const name = spec.package.replace(/(?:@|==)[^/@]+$/, '');
  if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name) || !/^(?:@[\w.-]+\/)?[\w-][\w.-]*(?:(?:@|==)[\w+.-]+)?$/.test(spec.package))
    throw new SetupError('Invalid registry package reference.');
  const bin = join(stage, kind === 'npx' ? 'node_modules/.bin' : 'bin');
  const args = kind === 'npx'
    ? ['install', '--prefix', stage, '--no-audit', '--no-fund', '--no-save', spec.package, ...(pi ? ['@earendil-works/pi-coding-agent'] : [])]
    : ['tool', 'install', spec.package.replace(/@([^/]+)$/, '==$1')];
  try {
    await run(pm, args, { cwd: stage, signal, env: { ...env, UV_TOOL_DIR: join(stage, 'tools'), UV_TOOL_BIN_DIR: bin }, maxBuffer: 8 * 1024 * 1024 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new SetupError(pm + ' is missing on this machine.');
    throw new SetupError(pm + ' could not install ' + name + '. Check package availability and network access.');
  }
  let bins: string[];
  if (kind === 'npx') {
    const manifest = JSON.parse(await readFile(local(stage, 'node_modules/' + name + '/package.json'), 'utf8'));
    bins = typeof manifest.bin === 'string' ? [name.split('/').pop()!] : Object.keys(manifest.bin ?? {});
  } else bins = await readdir(bin);
  const id = bins.find(b => b === name.split('/').pop()) ?? bins[0];
  if (!id) throw new SetupError('The package has no executable.');
  const path = local(bin, id + (kind === 'npx' && process.platform === 'win32' ? '.cmd' : ''));
  local(await realpath(stage), await realpath(path));
  return path;
}

export async function installTool(root: string, agent: RegistryAgent, env: NodeJS.ProcessEnv, request?: typeof fetch): Promise<Tool> {
  const s = source(agent);
  if (!s) throw new SetupError('No package for ' + registryPlatform() + '.');
  const parent = local(root, agent.id);
  for (const dir of [root, parent]) {
    ensurePrivateDir(dir);
    if ((await lstat(dir)).isSymbolicLink()) throw new SetupError('The package directory must not be a symlink.');
  }
  local(await realpath(root), await realpath(parent));
  // Each activation has a unique path. Do not replace files beneath a running agent.
  const stage = await mkdtemp(join(parent, agent.version.replace(/[^\w.+-]/g, '_') + '-'));
  const signal = AbortSignal.timeout(10 * 60_000);
  try {
    const pi = s.kind === 'npx' && agent.id === 'pi-acp' && /^pi-acp@/.test(s.spec.package) && !s.spec.env?.PI_ACP_PI_COMMAND && await needsPi(env);
    const command = s.kind === 'binary' ? await withRegistryRequest(env, request, f => stageBinary(s.spec, stage, f, signal))
      : await stagePackage(s.kind, s.spec, stage, env, signal, pi);
    const toolEnv = { ...s.spec.env };
    if (pi) {
      const companion = local(stage, 'node_modules/.bin/' + (process.platform === 'win32' ? 'pi.cmd' : 'pi'));
      local(await realpath(stage), await realpath(companion));
      toolEnv.PI_ACP_PI_COMMAND = companion;
    }
    return { command, args: s.spec.args ?? [], env: toolEnv };
  } catch (e) {
    await rm(stage, { recursive: true, force: true }).catch(() => {});
    if (e instanceof SetupError) throw e;
    throw new SetupError(signal.aborted ? 'Installation timed out.' : 'Failed to download or prepare the ACP package.');
  }
}
