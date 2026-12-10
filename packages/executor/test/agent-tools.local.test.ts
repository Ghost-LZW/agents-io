import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import { afterEach, describe, expect, it } from 'vitest';
import { AIO_SKILL_NAME, AIO_SKILL_TEXT, ExecAgentTools, formatAgentTools } from '@agents-io/protocol';
import { executorHerdrIntegrations, keepAgentTools } from '../src/agent-tools.js';
import { loadExecutorHarnessModules } from '../src/config.js';
import { herdrHomesOfProviders, HerdrIntegrations, parseHerdrStatus } from '../src/herdr-integration.js';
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

/**
 * A herdr that keeps its hooks as the real one does: in `$CLAUDE_CONFIG_DIR` (else `~/.claude`),
 * `$CODEX_HOME` (else `~/.codex`), and `~/.gemini/config` for antigravity-cli; every call logged
 * with the variables it ran with; an install into a home holding `.refuse` fails.
 */
function fakeHerdr(binDir: string): string {
  mkdirSync(binDir, { recursive: true });
  const bin = join(binDir, 'herdr');
  writeFileSync(
    bin,
    `#!/bin/sh
echo "$*|\${CLAUDE_CONFIG_DIR:-}|\${CODEX_HOME:-}" >> "$HERDR_LOG"
c="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"; x="\${CODEX_HOME:-$HOME/.codex}"; g="$HOME/.gemini/config"
st() { if [ -f "$1" ]; then echo "current (v10)"; else echo "not installed"; fi; }
case "$1 $2" in
  "integration status")
    echo "pi: not installed ($HOME/.pi/agent/extensions/herdr-agent-state.ts)"
    echo "claude: $(st "$c/hooks/herdr-agent-state.sh") ($c/hooks/herdr-agent-state.sh)"
    echo "codex: $(st "$x/herdr-agent-state.sh") ($x/herdr-agent-state.sh)"
    echo "antigravity-cli: $(st "$g/hooks/herdr-agent-state.sh") ($g/hooks/herdr-agent-state.sh)"
    echo "letta (experimental): not installed ($HOME/.letta/hooks/herdr-agent-session.sh)" ;;
  "integration install")
    case "$3" in
      claude) h="$c"; d="$c/hooks" ;; codex) h="$x"; d="$x" ;; antigravity-cli) h="$g"; d="$g/hooks" ;; *) exit 2 ;;
    esac
    if [ -f "$h/.refuse" ]; then echo "permission denied: $d" >&2; exit 3; fi
    /bin/mkdir -p "$d" && : > "$d/herdr-agent-state.sh" ;;
  *) exit 2 ;;
esac
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

describe("the executor keeps herdr's integration in every harness home it finds, beside the aio skill", () => {
  it('checks each home with its own variable, installs only what is not current, reports per home, and does the providers\' homes too', async () => {
    const b = base('aio-herdr-');
    const home = join(b, 'home');
    const binDir = join(b, 'bin');
    const stateDir = join(b, 'state');
    const work = join(b, 'claude-work');
    const codexEnv = join(b, 'codex-env');
    const refused = join(b, 'claude-refused');
    for (const d of [home, binDir, stateDir, work, codexEnv, refused, join(home, '.claude', 'hooks'), join(home, '.config', 'codex'), join(home, '.gemini', 'config')]) mkdirSync(d, { recursive: true });
    writeFileSync(join(refused, '.refuse'), '');
    // The default Claude home has it already (installed by hand, as herdr does by default).
    writeFileSync(join(home, '.claude', 'hooks', 'herdr-agent-state.sh'), '');
    const herdrBin = fakeHerdr(join(b, 'herdr-bin'));
    const herdrLog = join(b, 'herdr.log');
    const configPath = join(b, 'config.json');
    writeFileSync(configPath, JSON.stringify({ hosts: {}, harnesses: { work: { use: 'claude-code', configDir: work }, bad: { use: 'claude-code', configDir: refused } } }));
    const env = { HOME: home, XDG_STATE_HOME: join(b, 'xdg-state'), XDG_CONFIG_HOME: join(b, 'xdg-config'), PATH: binDir, CODEX_HOME: codexEnv, HERDR_LOG: herdrLog };
    const calls = () => readFileSync(herdrLog, 'utf8').trim().split('\n');
    const logs: string[] = [];
    const log = (level: string, msg: string) => void logs.push(`${level} ${msg}`);
    // herdr is found on the login shell's PATH (the service's has none).
    const herdr = executorHerdrIntegrations({ configPath, env, readLoginPath: async () => join(b, 'herdr-bin') });

    const first = await keepAgentTools({ stateDir, configPath, env, log, readLoginPath: async () => binDir, herdr });
    expect(Value.Check(ExecAgentTools, first)).toBe(true);
    expect(first.herdr?.path).toBe(herdrBin);
    const byDir = new Map(first.herdr!.homes.map((h) => [h.configDir, h]));
    expect(byDir.get(join(home, '.claude'))).toMatchObject({ harness: 'claude-code', target: 'claude', state: 'current' });
    expect(byDir.get(work)).toMatchObject({ harness: 'claude-code', target: 'claude', state: 'installed', note: 'was not installed' });
    expect(byDir.get(codexEnv)).toMatchObject({ harness: 'codex', target: 'codex', state: 'installed' });
    expect(byDir.get(join(home, '.config', 'codex'))).toMatchObject({ harness: 'codex', state: 'installed' });
    expect(byDir.get(join(home, '.gemini', 'config'))).toMatchObject({ harness: 'agy', target: 'antigravity-cli', state: 'installed' });
    expect(byDir.get(refused)).toMatchObject({ state: 'failed', note: expect.stringContaining('permission denied') });
    // ~/.codex does not exist: no home is made for herdr.
    expect(byDir.has(join(home, '.codex'))).toBe(false);
    expect(readFileSync(join(work, 'hooks', 'herdr-agent-state.sh'), 'utf8')).toBe('');
    expect(readFileSync(join(codexEnv, 'herdr-agent-state.sh'), 'utf8')).toBe('');
    expect(readFileSync(join(home, '.config', 'codex', 'herdr-agent-state.sh'), 'utf8')).toBe('');
    // Each home asked with its own variable; the one that was current never installed into.
    expect(calls()).toContain(`integration install claude|${work}|${codexEnv}`);
    expect(calls()).toContain(`integration install codex||${join(home, '.config', 'codex')}`);
    expect(calls().filter((c) => c.startsWith('integration install claude|') && c.includes(`|${join(home, '.claude')}|`))).toEqual([]);
    expect(formatAgentTools(first)).toMatch(/; herdr: 6 homes: 1 current, 4 installed; claude-code \(.*claude-refused\): failed, herdr integration install claude: permission denied/);
    expect(logs.some((l) => l.startsWith('info herdr integration:') && l.includes(`installed ${work}`))).toBe(true);
    expect(logs.some((l) => l.startsWith('warn herdr integration: claude in') && l.includes(refused))).toBe(true);

    // The next start: everything current, nothing installed again.
    rmSync(herdrLog);
    const again = await keepAgentTools({ stateDir, configPath, env, readLoginPath: async () => binDir, herdr: executorHerdrIntegrations({ configPath, env, readLoginPath: async () => join(b, 'herdr-bin') }) });
    expect(again.herdr!.homes.filter((h) => h.state !== 'failed').every((h) => h.state === 'current')).toBe(true);
    expect(calls().filter((c) => c.startsWith('integration install') && !c.includes(refused))).toEqual([]);

    // A provider names a home not seen yet (a launcher's, one added by path): it gets the integration; a home
    // herdr would not put it in (agy's own dir, outside ~/.gemini/config) is not touched.
    const added = join(b, 'codex-added');
    mkdirSync(added);
    const modules = await loadExecutorHarnessModules();
    const decided = await herdr.ensure(
      herdrHomesOfProviders(
        [
          { kind: 'codex', homeAbs: added },
          { kind: 'codex', homeAbs: codexEnv },
          { kind: 'agy', homeAbs: join(home, '.gemini', 'antigravity-cli') },
        ],
        modules,
      ),
    );
    expect(decided).toEqual([{ harness: 'codex', target: 'codex', configDir: added, state: 'installed', note: 'was not installed' }]);
    mkdirSync(join(home, '.gemini', 'antigravity-cli'));
    const [outside] = await herdr.ensure(herdrHomesOfProviders([{ kind: 'agy', homeAbs: join(home, '.gemini', 'antigravity-cli') }], modules));
    expect(outside).toMatchObject({ state: 'not_applicable', note: expect.stringContaining('outside this home') });
    expect((await herdr.report())!.homes.map((h) => h.configDir)).toEqual(expect.arrayContaining([added, join(home, '.gemini', 'antigravity-cli')]));

    // Another user's home is never touched.
    const other = await new HerdrIntegrations({ env, locate: () => ({ path: herdrBin }), uid: 4242 }).ensure([{ harness: 'codex', target: 'codex', configDir: added, env: 'CODEX_HOME' }]);
    expect(other).toEqual([expect.objectContaining({ state: 'not_applicable', note: expect.stringContaining('not this user') })]);
  });

  it('does nothing where herdr is not on the machine or observe.herdr is off, and says so without a line for a person', async () => {
    const b = base('aio-herdr-none-');
    const home = join(b, 'home');
    const stateDir = join(b, 'state');
    for (const d of [home, stateDir, join(home, '.claude')]) mkdirSync(d, { recursive: true });
    const configPath = join(b, 'config.json');
    writeFileSync(configPath, JSON.stringify({ hosts: {}, harnesses: {} }));
    const env = { HOME: home, XDG_STATE_HOME: join(b, 'xdg-state'), PATH: '/usr/bin:/bin' };
    const none = await keepAgentTools({ stateDir, configPath, env, readLoginPath: async () => undefined, herdr: executorHerdrIntegrations({ configPath, env, readLoginPath: async () => undefined }) });
    expect(none.herdr).toEqual({ note: 'herdr is not installed on this machine', homes: [] });
    expect(formatAgentTools(none)).not.toContain('herdr');

    const herdrDir = join(b, 'herdr-bin');
    fakeHerdr(herdrDir);
    writeFileSync(configPath, JSON.stringify({ hosts: {}, harnesses: {}, observe: { herdr: 'off' } }));
    const off = await keepAgentTools({ stateDir, configPath, env: { ...env, PATH: herdrDir }, readLoginPath: async () => undefined, herdr: executorHerdrIntegrations({ configPath, env: { ...env, PATH: herdrDir }, readLoginPath: async () => undefined }) });
    expect(off.herdr).toEqual({ note: 'observe.herdr is off', homes: [] });
  });
});

describe('parseHerdrStatus', () => {
  it('reads each integration, its state and where its hook is', () => {
    const m = parseHerdrStatus('claude: current (v10) (/h/.config/claude/hooks/herdr-agent-state.sh)\nletta (experimental): not installed (/h/.letta/hooks/x.sh)\ncodex: outdated (v7, current v8) (/h/.codex/herdr-agent-state.sh)\n');
    expect(m.get('claude')).toEqual({ state: 'current (v10)', path: '/h/.config/claude/hooks/herdr-agent-state.sh' });
    expect(m.get('letta')).toEqual({ state: 'not installed', path: '/h/.letta/hooks/x.sh' });
    expect(m.get('codex')).toEqual({ state: 'outdated (v7, current v8)', path: '/h/.codex/herdr-agent-state.sh' });
  });
});
