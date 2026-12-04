#!/usr/bin/env node
// The standalone check: agents-io works on its own, with none of its sibling projects installed,
// and its core never imports one, shells out to one, or reads one's configuration. Node only, no dependencies.
//
//   node scripts/standalone-check.mjs scan         reads text only (no build): the core sources, manifests,
//                                                  workflows and READMEs name no sibling project; the README's
//                                                  quick start blocks parse (and the translation has the same)
//   node scripts/standalone-check.mjs quickstart   runs the README's quick start end to end: a copy of the
//                                                  working tree in a fresh directory, a fresh HOME, a minimal
//                                                  environment, and tripwire executables named after the sibling
//                                                  binaries first on PATH; fails when a block fails, the stub
//                                                  agent's answer does not show, or a tripwire fired
//   node scripts/standalone-check.mjs [all]        both (`pnpm standalone:check`)
//   … --root <dir>   another checkout          … --keep   keep quickstart's temp directories
//
// The quick start is what README.md says: every fenced sh block after a `<!-- quickstart … -->` marker,
// in order, in one bash. Marker attributes:
//   background        the block starts a process with `&` and goes on; `$!` is that process
//   ready="<text>"    (with background) wait until the output shows <text> before the next block
//   expect="<text>"   the block's stdout must contain <text>
//   timeout=<s>       seconds the block may take (default 120)
// Every background process must have exited once the blocks are done (the README stops what it starts).
//
// Justified mentions of a sibling project in scanned files: scripts/standalone-allowlist.json,
// entries { "file", "contains", "reason" }. An entry that matches nothing is an error, so the list stays small.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------------------------
// The sibling projects. Derived from their manifests (package names, binaries, environment
// variables, config locations) and written here as generic patterns, so a new binary or package of
// the same project is caught as well.

/**
 * Project names: a word on its own, in any case, or the head of a camelCase / PascalCase identifier.
 * Some of the sibling projects are private, so this public repository does not spell their names:
 * they come from STANDALONE_SIBLINGS (comma-separated; in CI the repository variable of that name),
 * and only their SHA-256 digests are here, so a missing, partial or mistyped list fails the check
 * instead of passing it unnoticed.
 */
const SIBLING_DIGESTS = [
  '86d27eddecc0e46263306f5d13c7b29e82d0fce224e7a135417fdbc820690acd',
  '74cd18c016d902f940554dfd07545f219064b27fe6e890e9447f0c9e377903a8',
  '507a9a8be3d145a86daa9644b28bf42a8dc0720d8baeabdf0406c393692bf082',
];
const SIBLINGS = siblingNames();
/** The tripwires on PATH: each project's main program has the project's name (the scan also matches `<name>-*` programs). */
const SIBLING_BINARIES = [...SIBLINGS];
const NAMES = SIBLINGS.join('|');
/** npm / Python package names (`<name>`, `<name>-*`, `<name>_*`, `@<name>/…`) and Go module paths (`<host>/<owner>/<name>/…`). */
const PACKAGE_RE = new RegExp(`^(?:@(?:${NAMES})/.+|(?:${NAMES})(?:[-_][\\w.-]+)?(?:/.*)?|[\\w.-]+\\.[a-z]+/[\\w.-]+/(?:${NAMES})(?:/.*)?)$`, 'i');
const BINARY_RE = new RegExp(`^(?:${NAMES})(?:-[a-z0-9-]+)?$`);
const ENV_RE = new RegExp(`\\b(?:${NAMES.toUpperCase()})_[A-Z0-9_]*`);
const CONFIG_PATH_RE = new RegExp(`(?:~/|\\$HOME/|\\$\\{HOME\\}/|homedir\\(\\)[^\\n]*['"\`]|\\.config/|/etc/)\\.?(?:${NAMES})\\b`, 'i');
/** A word on its own in any case (`name`, `Name`, `NAME`), or the head or a part of an identifier (`nameClient`, `NameRun`, `useName`). */
const MENTION_RES = [
  new RegExp(`\\b(?:${NAMES})\\b`, 'i'),
  new RegExp(`\\b(?:${NAMES})(?=[A-Z0-9_])`),
  new RegExp(`(?:\\b|[a-z0-9])(${SIBLINGS.map(cap).join('|')})(?![a-z])`),
];
/** Import forms: ES import / export-from / dynamic import / require, Go imports, Python imports. */
const IMPORT_RES = [
  /\b(?:import|export)\s[^'"`]*?\bfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*['"]([^'"]+)['"]/g,
  /\b(?:import|require)\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g,
  /^\s*(?:import\s+)?(?:[\w.]+\s+)?"([^"]+)"\s*$/g, // Go: `import "x"`, or a line of an import block
  /^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/g, // Python
  /^\s*(?:require\s+)?([\w.-]+\.[a-z]+\/[\w./-]+)\s+v\d/g, // go.mod
];
const STRING_RE = /'([^'\\\n]*(?:\\.[^'\\\n]*)*)'|"([^"\\\n]*(?:\\.[^"\\\n]*)*)"|`([^`\\]*(?:\\.[^`\\]*)*)`/g;

function cap(s) {
  return s[0].toUpperCase() + s.slice(1);
}

// ---------------------------------------------------------------------------------------------

const argv = process.argv.slice(2);
const rootAt = argv.indexOf('--root');
const root = rootAt >= 0 && argv[rootAt + 1] ? resolve(argv[rootAt + 1]) : fileURLToPath(new URL('..', import.meta.url));
const keep = argv.includes('--keep');
const mode = argv.find((a, i) => !a.startsWith('--') && argv[i - 1] !== '--root') ?? 'all';
const SELF = ['scripts/standalone-check.mjs', 'scripts/standalone-allowlist.json'];
const ALLOWLIST = join(root, 'scripts', 'standalone-allowlist.json');
const README = 'README.md';
const TRANSLATIONS = ['README.zh-CN.md'];

const rel = (p) => relative(root, p).split(sep).join('/');
const log = (s = '') => process.stdout.write(`${s}\n`);
const fail = (s) => process.stdout.write(`FAIL ${s}\n`);

// ---------------------------------------------------------------------------------------------
// scan

/** The files the scan reads: production sources, scripts, examples, manifests, workflows, READMEs. */
function scanFiles() {
  const out = [];
  const code = /\.(?:[cm]?[jt]sx?|json|go|mod|py|sh|ya?ml)$/;
  const walk = (dir, test) => {
    let names;
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name === 'node_modules' || name === 'dist' || name === '.git') continue;
      const p = join(dir, name);
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p, test);
      else if (st.isFile() && test(name) && !/\.d\.ts$/.test(name)) out.push(p);
    }
  };
  for (const group of ['packages', 'harness', 'channel', 'plugin']) {
    for (const pkg of safeDir(join(root, group))) {
      walk(join(root, group, pkg, 'src'), (n) => code.test(n));
      walk(join(root, group, pkg, 'bin'), () => true);
      walk(join(root, group, pkg, 'examples'), (n) => code.test(n));
      if (existsSync(join(root, group, pkg, 'package.json'))) out.push(join(root, group, pkg, 'package.json'));
    }
  }
  walk(join(root, 'examples'), (n) => code.test(n));
  walk(join(root, 'scripts'), (n) => code.test(n));
  walk(join(root, 'persona-plugin'), (n) => /\.(?:go|mod|json|sh)$/.test(n));
  walk(join(root, '.github'), (n) => code.test(n));
  for (const f of ['package.json', 'pnpm-workspace.yaml', 'tsconfig.json', 'vitest.config.ts', README, ...TRANSLATIONS]) if (existsSync(join(root, f))) out.push(join(root, f));
  return [...new Set(out)].filter((p) => !SELF.includes(rel(p))).sort();
}

function safeDir(dir) {
  try {
    return readdirSync(dir).filter((n) => statSync(join(dir, n)).isDirectory());
  } catch {
    return [];
  }
}

/** What one line does with a sibling project, most specific first; undefined when nothing. */
function classify(line) {
  for (const re of IMPORT_RES) {
    re.lastIndex = 0;
    for (const m of line.matchAll(re)) {
      const spec = m[1] ?? m[2];
      if (spec && PACKAGE_RE.test(spec)) return `imports a sibling project's package (${spec})`;
    }
  }
  STRING_RE.lastIndex = 0;
  for (const m of line.matchAll(STRING_RE)) {
    const s = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    const head = s.split(/\s+/)[0] ?? '';
    const base = head.split('/').pop() ?? '';
    if (BINARY_RE.test(base) || PACKAGE_RE.test(s)) return `names a sibling project's binary or package (${JSON.stringify(s.slice(0, 60))})`;
  }
  const env = ENV_RE.exec(line);
  if (env) return `reads a sibling project's environment variable (${env[0]})`;
  const path = CONFIG_PATH_RE.exec(line);
  if (path) return `reads a sibling project's configuration (${path[0]})`;
  const mention = MENTION_RES.map((re) => re.exec(line)).find(Boolean);
  if (mention) return `mentions a sibling project (${mention[1] ?? mention[0]}): a config key, an identifier or a comment`;
  return undefined;
}

function loadAllowlist() {
  if (!existsSync(ALLOWLIST)) return [];
  const raw = JSON.parse(readFileSync(ALLOWLIST, 'utf8'));
  const entries = Array.isArray(raw) ? raw : (raw.entries ?? []);
  for (const [i, e] of entries.entries()) {
    if (typeof e?.file !== 'string' || typeof e?.contains !== 'string' || typeof e?.reason !== 'string' || !e.reason.trim())
      throw new Error(`${rel(ALLOWLIST)}: entries[${i}] needs "file", "contains" and a "reason"`);
  }
  return entries.map((e) => ({ ...e, used: false }));
}

function scan() {
  const allow = loadAllowlist();
  const files = scanFiles();
  const findings = [];
  for (const file of files) {
    const r = rel(file);
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      const why = classify(line);
      if (!why) return;
      const a = allow.find((e) => e.file === r && line.includes(e.contains));
      if (a) a.used = true;
      else findings.push(`${r}:${i + 1}: ${why}\n      ${line.trim().slice(0, 160)}`);
    });
  }
  const stale = allow.filter((e) => !e.used);
  let ok = true;
  log(`standalone-check scan: ${files.length} files (core sources, scripts, examples, manifests, workflows, READMEs)`);
  for (const f of findings) fail(f);
  for (const e of stale) fail(`${rel(ALLOWLIST)}: the entry for ${e.file} (${JSON.stringify(e.contains)}) matches nothing; remove it`);
  if (findings.length || stale.length) {
    ok = false;
    log(`\n${findings.length} finding(s). The core must not import, run, or read the configuration of a sibling project`);
    log(`(${SIBLINGS.join(', ')}). Remove the dependency; a mention that is justified goes into ${rel(ALLOWLIST)} with its reason.`);
  }
  // The quick start's blocks parse, and a translation carries the same commands.
  try {
    const blocks = quickstartBlocks(README);
    log(`quick start: ${blocks.length} blocks in ${README}`);
    for (const t of TRANSLATIONS) {
      if (!existsSync(join(root, t))) continue;
      const other = quickstartBlocks(t, { optional: true });
      if (!other.length) continue;
      const same = other.length === blocks.length && other.every((b, i) => b.code === blocks[i].code && b.marker === blocks[i].marker);
      if (!same) {
        ok = false;
        fail(`${t}: its quick start blocks differ from ${README}'s (the commands and markers must be the same; only the prose is translated)`);
      }
    }
  } catch (e) {
    ok = false;
    fail(e.message);
  }
  log(ok ? 'standalone-check scan: ok' : 'standalone-check scan: FAILED');
  return ok;
}

// ---------------------------------------------------------------------------------------------
// the README's quick start

const ATTRS = new Set(['background', 'ready', 'expect', 'timeout']);

/** The marked blocks of a README, in order: { code, attrs, line, marker }. */
function quickstartBlocks(file, { optional = false } = {}) {
  const text = readFileSync(join(root, file), 'utf8');
  const markers = [...text.matchAll(/<!--\s*quickstart\b([^]*?)-->/g)];
  if (!markers.length) {
    if (optional) return [];
    throw new Error(`${file}: no <!-- quickstart --> markers: the quick start section lost them`);
  }
  const blocks = markers.map((m) => {
    const line = text.slice(0, m.index).split('\n').length;
    const after = text.slice(m.index + m[0].length);
    const fence = /^\s*\n```(sh|bash|shell)\n([^]*?)\n```/.exec(after);
    if (!fence) throw new Error(`${file}:${line}: a quickstart marker must be followed by a fenced sh block`);
    const attrs = {};
    for (const a of m[1].trim().matchAll(/([\w-]+)(?:=(?:"([^"]*)"|(\S+)))?/g)) {
      if (!ATTRS.has(a[1])) throw new Error(`${file}:${line}: unknown quickstart attribute ${a[1]} (known: ${[...ATTRS].join(', ')})`);
      attrs[a[1]] = a[2] ?? a[3] ?? true;
    }
    if (attrs.ready !== undefined && !attrs.background) throw new Error(`${file}:${line}: ready= needs background`);
    if (attrs.timeout !== undefined && !(Number(attrs.timeout) > 0)) throw new Error(`${file}:${line}: timeout= is seconds`);
    return { code: fence[2], attrs, line, marker: m[1].trim() };
  });
  if (!optional) {
    if (!blocks.some((b) => b.attrs.background)) throw new Error(`${file}: the quick start starts no daemon (no block marked background)`);
    if (!blocks.some((b) => typeof b.attrs.expect === 'string' && b.attrs.expect)) throw new Error(`${file}: the quick start checks no answer (no block with expect="…")`);
  }
  return blocks;
}

/** The working tree as a clone would have it, plus files not yet committed (not the ignored ones). */
function copyTree(to) {
  const r = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'buffer', maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`git ls-files failed in ${root}: ${r.stderr?.toString() ?? r.error?.message}`);
  let n = 0;
  for (const f of r.stdout.toString('utf8').split('\0').filter(Boolean)) {
    const src = join(root, f);
    let st;
    try {
      st = lstatSync(src);
    } catch {
      continue; // deleted in the working tree
    }
    const dst = join(to, f);
    mkdirSync(dirname(dst), { recursive: true });
    if (st.isSymbolicLink()) symlinkSync(readlinkSync(src), dst);
    else if (st.isFile()) {
      copyFileSync(src, dst);
      chmodSync(dst, st.mode & 0o777);
    } else continue;
    n++;
  }
  return n;
}

function tripwires(dir, hits) {
  mkdirSync(dir, { recursive: true });
  for (const name of SIBLING_BINARIES) {
    const p = join(dir, name);
    writeFileSync(p, `#!/bin/sh\n# standalone-check tripwire: agents-io ran a sibling project's binary.\necho "$0 $*" >> '${join(hits, name)}'\necho "standalone-check: tripwire: ${name} was run" >&2\nexit 97\n`);
    chmodSync(p, 0o755);
  }
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function quickstart() {
  let blocks;
  try {
    blocks = quickstartBlocks(README);
  } catch (e) {
    fail(e.message);
    return false;
  }
  // macOS's tmpdir is long; a unix socket path has ~100 bytes.
  const base = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'aio-qs-'));
  const work = join(base, 'agents-io');
  const home = join(base, 'home');
  const wires = join(base, 'tripwires');
  const hits = join(base, 'tripwire-hits');
  for (const d of [work, home, hits]) mkdirSync(d, { recursive: true });
  tripwires(wires, hits);
  log(`standalone-check quickstart: ${blocks.length} blocks from ${README}`);
  log(`  working tree copy ${work} (${copyTree(work)} files)`);
  log(`  HOME ${home}; tripwires first on PATH: ${SIBLING_BINARIES.join(', ')}`);

  // A minimal environment: no variable of the caller's but these (no sibling project's, no npm_config_*, no XDG_*).
  const env = {
    PATH: `${wires}:${process.env.PATH ?? '/usr/bin:/bin'}`,
    HOME: home,
    USER: userInfo().username,
    LOGNAME: userInfo().username,
    TMPDIR: base,
    TERM: 'dumb',
    NO_COLOR: '1',
    ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
    ...(process.env.CI ? { CI: process.env.CI } : {}),
  };
  const sh = spawn('bash', ['--noprofile', '--norc'], { cwd: work, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let exited;
  const exit = new Promise((r) => sh.on('exit', (code, signal) => r((exited = { code, signal }))));
  let all = '';
  let stdout = '';
  const listeners = new Set();
  const feed = (chunk, toStdout) => {
    const s = chunk.toString('utf8');
    all += s;
    if (toStdout) stdout += s;
    const shown = s.replace(/__QS_[A-Z]+_\w+[^\n]*\n?/g, '');
    if (shown) process.stdout.write(shown);
    for (const l of listeners) l();
  };
  sh.stdout.on('data', (c) => feed(c, true));
  sh.stderr.on('data', (c) => feed(c, false));
  const nonce = Math.random().toString(36).slice(2, 10);
  /** Resolves when `test()` holds, or with the reason it never will. */
  const until = (test, ms) =>
    new Promise((done) => {
      const check = () => {
        if (test()) return finish(undefined);
        if (exited) return finish(`the shell exited (code ${exited.code}${exited.signal ? `, ${exited.signal}` : ''})`);
      };
      const timer = setTimeout(() => finish(`timed out after ${ms / 1000} s`), ms);
      const finish = (why) => {
        clearTimeout(timer);
        clearInterval(poll);
        listeners.delete(check);
        done(why);
      };
      // Output and the shell's exit wake it; the poll sees a background process that ended silently.
      const poll = setInterval(check, 250);
      listeners.add(check);
      void exit.then(check);
      check();
    });

  sh.stdin.write('set -e\n');
  const background = [];
  let ok = true;
  let failure;
  for (const [i, b] of blocks.entries()) {
    const where = `${README}:${b.line} (block ${i + 1}/${blocks.length}${b.attrs.background ? ', background' : ''})`;
    log(`\n--- ${where}`);
    for (const l of b.code.split('\n')) log(`$ ${l}`);
    const from = all.length;
    const outFrom = stdout.length;
    const done = `__QS_DONE_${nonce}_${i}`;
    sh.stdin.write(`{\n${b.code}\n} </dev/null\necho "${done} \${!:-}"\n`);
    const timeout = Number(b.attrs.timeout ?? 120) * 1000;
    const why = await until(() => all.includes(done, from), timeout);
    if (why) {
      failure = `${where}: ${why}`;
      break;
    }
    const out = stdout.slice(outFrom);
    if (b.attrs.background) {
      const pid = Number(new RegExp(`${done} (\\d+)`).exec(all.slice(from))?.[1]);
      if (!pid) {
        failure = `${where}: marked background, but it started no process ($! is empty)`;
        break;
      }
      background.push({ pid, where });
      if (typeof b.attrs.ready === 'string') {
        const ready = b.attrs.ready;
        const w = await until(() => all.includes(ready, from) || !alive(pid), 60_000);
        if (w || !all.includes(ready, from)) {
          failure = `${where}: the background process never said ${JSON.stringify(ready)}${w ? ` (${w})` : ' (it exited)'}`;
          break;
        }
      }
    }
    if (typeof b.attrs.expect === 'string' && !out.includes(b.attrs.expect)) {
      failure = `${where}: its output lacks ${JSON.stringify(b.attrs.expect)}`;
      break;
    }
  }
  if (!failure) {
    sh.stdin.end('exit 0\n');
    const why = await until(() => exited !== undefined, 30_000);
    if (why) failure = `the shell did not exit after the last block (${why})`;
    // The README stops what it starts.
    for (const b of background) {
      const deadline = Date.now() + 15_000;
      while (alive(b.pid) && Date.now() < deadline) await sleep(100);
      if (alive(b.pid)) failure ??= `${b.where}: process ${b.pid} still runs after the quick start's last block (the README must stop it)`;
    }
  }
  // Whatever is left of the shell's process group.
  for (const sig of ['SIGTERM', 'SIGKILL']) {
    try {
      process.kill(-sh.pid, sig);
    } catch {}
    if (sig === 'SIGTERM') await sleep(1000);
  }
  sh.stdin.destroy();

  const fired = safeFiles(hits);
  if (fired.length) {
    ok = false;
    for (const f of fired) fail(`tripwire ${f}: a sibling project's binary was run: ${readFileSync(join(hits, f), 'utf8').trim().split('\n').join(' | ')}`);
  }
  const installed = siblingPackages(work);
  if (installed.length) {
    ok = false;
    fail(`a sibling project's package was installed: ${installed.join(', ')}`);
  }
  if (failure) {
    ok = false;
    fail(failure);
    log('\nlast output:');
    log(all.split('\n').filter((l) => !l.includes(`__QS_`)).slice(-40).join('\n'));
  }
  if (keep || !ok) log(`\n(temp directories kept: ${base})`);
  if (!keep && ok) rmSync(base, { recursive: true, force: true });
  log(ok ? '\nstandalone-check quickstart: ok' : '\nstandalone-check quickstart: FAILED');
  return ok;
}

function safeFiles(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Packages in the copy's pnpm store directory whose name is a sibling project's. */
function siblingPackages(work) {
  return safeFiles(join(work, 'node_modules', '.pnpm'))
    .map((d) => /^(@[^+@]+\+[^@]+|[^@]+)@/.exec(d)?.[1]?.replace('+', '/'))
    .filter((n) => n && PACKAGE_RE.test(n));
}

// ---------------------------------------------------------------------------------------------

const modes = { scan: () => scan(), quickstart: () => quickstart(), all: async () => scan() && (await quickstart()) };
if (!modes[mode]) {
  console.error('usage: node scripts/standalone-check.mjs [scan | quickstart | all] [--root <dir>] [--keep]');
  process.exit(2);
}
process.exitCode = (await modes[mode]()) ? 0 : 1;

/** The sibling project names from STANDALONE_SIBLINGS, checked against SIBLING_DIGESTS (both ways). */
function siblingNames() {
  const raw = process.env.STANDALONE_SIBLINGS ?? '';
  const names = [...new Set(raw.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean))];
  const digest = (n) => createHash('sha256').update(n).digest('hex');
  const known = new Set(SIBLING_DIGESTS);
  const unknown = names.filter((n) => !known.has(digest(n)));
  const missing = SIBLING_DIGESTS.length - names.filter((n) => known.has(digest(n))).length;
  if (!names.length || unknown.length || missing) {
    console.error(
      'standalone-check: STANDALONE_SIBLINGS must list the sibling projects (comma-separated), exactly the ones whose digests are in this script' +
        (unknown.length ? `; ${unknown.length} name(s) not among them` : '') + (missing ? `; ${missing} missing` : '') +
        '. In CI it is the repository variable STANDALONE_SIBLINGS.',
    );
    process.exit(2);
  }
  return names;
}
