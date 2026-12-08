#!/usr/bin/env node
// Builds the executor (`aio-exec`) as one file per platform with `bun build --compile`
// (docs/design/executor-packaging): no Node.js, package manager or node_modules on the machine that
// runs it. Node only, no dependencies; needs the pinned bun on PATH, `unzip`, a `tar` that writes xz
// (GNU tar with xz installed, or macOS's), and a prior `pnpm build` (the entry is packages/executor/dist/main.js, the file
// `node` runs today).
//
//   node scripts/build-exec.mjs [--targets darwin-arm64,linux-x64,…] [--out dist-exec]
//                               [--release-url <url>] [--sign | --no-sign]
//
// Writes, under --out (default dist-exec/):
//   <target>/aio-exec                the binary
//   aio-exec-<target>.tar.{xz,gz}    it, packed
//   install.sh                       scripts/install-exec.sh, pointed at --release-url
//   SHA256SUMS                       sha256sum format, of the archives and install.sh
//
// --release-url: where the release's files will be downloaded from (default: from GITHUB_REPOSITORY and
//   a GITHUB_REF_NAME starting with exec-v, else left open: install.sh then needs AIO_EXEC_BASE_URL).
// --sign: re-sign the darwin binaries ad hoc (`codesign`, macOS only; the appended payload breaks
//   their signature). Default: when codesign is there. --sign without it fails; on other hosts the
//   darwin binaries are built unsigned and the run says so (install.sh re-signs on the Mac then).
//
// Pinned: bun BUN_VERSION (the `ws` layer of older bun hides refused upgrades, §3 #3). The target
// runtimes come from that bun release's zips, checked against its SHASUMS256.txt and cached in
// $XDG_CACHE_HOME/agents-io/bun-v<version> (§3 #9), and are passed as --compile-executable-path.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const BUN_VERSION = '1.4.5';

/** Our target name → bun's `--target` and the release zip with that runtime. */
export const TARGETS = {
  'darwin-arm64': { bun: 'bun-darwin-arm64', zip: 'bun-darwin-aarch64' },
  'darwin-x64': { bun: 'bun-darwin-x64', zip: 'bun-darwin-x64' },
  'linux-x64': { bun: 'bun-linux-x64', zip: 'bun-linux-x64' },
  'linux-arm64': { bun: 'bun-linux-arm64', zip: 'bun-linux-aarch64' },
};

function realPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const root = resolve(dirname(realPath(fileURLToPath(import.meta.url))), '..');
const ENTRY = join(root, 'packages', 'executor', 'dist', 'main.js');
const INSTALLER = join(root, 'scripts', 'install-exec.sh');
const RELEASE_URL_MARK = '@RELEASE_URL@';

const say = (msg) => process.stderr.write(`build-exec: ${msg}\n`);
function fail(msg) {
  say(msg);
  process.exit(1);
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'], ...opts });
  if (r.error) fail(`cannot run ${cmd}: ${r.error.message}`);
  if (r.status !== 0) fail(`${cmd} ${args.join(' ')} exited ${r.status ?? r.signal}`);
  return r;
}

const has = (cmd, args = ['--version']) => {
  const r = spawnSync(cmd, args, { stdio: 'ignore' });
  return !r.error;
};

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

async function download(url, file) {
  // A connection kept alive from an earlier download can be closed by the server while a target
  // compiles (a minute with signing): the next fetch on it fails at once. Retry on a new one.
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { redirect: 'follow' });
      if (!res.ok) fail(`GET ${url}: ${res.status} ${res.statusText}`);
      const part = `${file}.part`;
      writeFileSync(part, Buffer.from(await res.arrayBuffer()));
      renameSync(part, file);
      return;
    } catch (err) {
      const why = err instanceof Error ? `${err.message}${err.cause instanceof Error ? ` (${err.cause.message})` : ''}` : String(err);
      if (attempt >= 3) fail(`GET ${url}: ${why}`);
      say(`GET ${url} failed (${why}); trying again`);
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
}

/** The runtime of one target from the pinned bun release, verified; its path. */
async function runtime(target, cache) {
  const { zip } = TARGETS[target];
  const exe = join(cache, zip, 'bun');
  if (existsSync(exe)) return exe;
  const base = `https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}`;
  const sums = join(cache, 'SHASUMS256.txt');
  if (!existsSync(sums)) await download(`${base}/SHASUMS256.txt`, sums);
  const want = readFileSync(sums, 'utf8')
    .split('\n')
    .map((l) => l.trim().split(/\s+\*?/))
    .find(([, name]) => name === `${zip}.zip`)?.[0];
  if (!want) fail(`${zip}.zip is not in bun ${BUN_VERSION}'s SHASUMS256.txt`);
  const file = join(cache, `${zip}.zip`);
  say(`fetching the ${target} runtime (bun ${BUN_VERSION})`);
  await download(`${base}/${zip}.zip`, file);
  const got = sha256(file);
  if (got !== want) {
    rmSync(file, { force: true });
    fail(`${zip}.zip: sha256 ${got}, the release says ${want}`);
  }
  // Unpacked aside and renamed into place whole: a cut-short unzip never leaves a `bun` that the
  // existsSync above would take for a verified one.
  const scratch = mkdtempSync(join(cache, `.${zip}-`));
  run('unzip', ['-q', '-o', file, '-d', scratch]);
  rmSync(file, { force: true });
  const unpacked = join(scratch, zip, 'bun');
  if (!existsSync(unpacked)) fail(`${zip}.zip has no ${zip}/bun`);
  chmodSync(unpacked, 0o755);
  rmSync(join(cache, zip), { recursive: true, force: true });
  renameSync(join(scratch, zip), join(cache, zip));
  rmSync(scratch, { recursive: true, force: true });
  return exe;
}

function defaultReleaseUrl(env = process.env) {
  const tag = env.GITHUB_REF_NAME ?? '';
  if (env.GITHUB_REPOSITORY && tag.startsWith('exec-v')) return `https://github.com/${env.GITHUB_REPOSITORY}/releases/download/${tag}`;
  return undefined;
}

async function main() {
  const { values } = parseArgs({
    options: {
      targets: { type: 'string' },
      out: { type: 'string' },
      'release-url': { type: 'string' },
      sign: { type: 'boolean' },
      'no-sign': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write('usage: node scripts/build-exec.mjs [--targets a,b] [--out dist-exec] [--release-url <url>] [--sign | --no-sign]\n');
    return;
  }
  const targets = (values.targets ?? Object.keys(TARGETS).join(',')).split(',').map((t) => t.trim()).filter(Boolean);
  if (targets.length === 0) fail('no targets selected');
  for (const t of targets) if (!(t in TARGETS)) fail(`unknown target ${t} (known: ${Object.keys(TARGETS).join(', ')})`);
  const out = resolve(values.out ?? join(root, 'dist-exec'));
  const canSign = process.platform === 'darwin' && has('codesign', ['-h']);
  const sign = values['no-sign'] ? false : (values.sign ?? canSign);
  if (sign && !canSign) fail('--sign needs codesign (macOS)');

  const bunV = spawnSync('bun', ['--version'], { encoding: 'utf8' });
  if (bunV.error) fail(`bun ${BUN_VERSION} is not on PATH`);
  if (bunV.stdout.trim() !== BUN_VERSION) fail(`bun ${bunV.stdout.trim()} on PATH; this build is pinned to ${BUN_VERSION}`);
  if (!existsSync(ENTRY)) fail(`${ENTRY} is missing: run pnpm build first`);

  const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'agents-io', `bun-v${BUN_VERSION}`);
  mkdirSync(cache, { recursive: true });
  mkdirSync(out, { recursive: true });
  const assets = [];

  // Every runtime first, then the compiles: no download waits behind a compile.
  const runtimes = {};
  for (const target of targets) runtimes[target] = await runtime(target, cache);
  for (const target of targets) {
    const dir = join(out, target);
    mkdirSync(dir, { recursive: true });
    const bin = join(dir, 'aio-exec');
    const exe = runtimes[target];
    say(`compiling ${target}`);
    run('bun', [
      'build',
      ENTRY,
      '--compile',
      '--minify',
      // A compiled binary reads .env and bunfig.toml from the current directory by default; .env
      // values would reach every harness's environment (§3 #6).
      '--no-compile-autoload-dotenv',
      '--no-compile-autoload-bunfig',
      `--target=${TARGETS[target].bun}`,
      `--compile-executable-path=${exe}`,
      `--outfile=${bin}`,
    ], { cwd: root });
    if (target.startsWith('darwin')) {
      if (sign) {
        run('codesign', ['--remove-signature', bin]);
        run('codesign', ['-s', '-', bin]);
      } else say(`${target}: not re-signed (no codesign here); install.sh re-signs it ad hoc on the Mac`);
    }
    const gz = `aio-exec-${target}.tar.gz`;
    run('tar', ['-C', dir, '-czf', join(out, gz), 'aio-exec']);
    assets.push(gz);
    // install.sh takes .tar.xz on macOS and wherever xz is installed: always both.
    const xzName = `aio-exec-${target}.tar.xz`;
    run('tar', ['-C', dir, '-cJf', join(out, xzName), 'aio-exec']);
    assets.push(xzName);
  }

  const releaseUrl = (values['release-url'] ?? defaultReleaseUrl())?.replace(/\/+$/, '');
  let installer = readFileSync(INSTALLER, 'utf8');
  if (releaseUrl) installer = installer.split(RELEASE_URL_MARK).join(releaseUrl);
  else say('no --release-url: install.sh needs AIO_EXEC_BASE_URL');
  writeFileSync(join(out, 'install.sh'), installer, { mode: 0o755 });
  assets.push('install.sh');

  const sums = assets.map((a) => `${sha256(join(out, a))}  ${a}\n`).join('');
  writeFileSync(join(out, 'SHA256SUMS'), sums);
  process.stdout.write(sums);
  say(`wrote ${out}`);
}

if (process.argv[1] && realPath(process.argv[1]) === realPath(fileURLToPath(import.meta.url))) {
  main().catch((e) => fail(e instanceof Error ? e.message : String(e)));
}
