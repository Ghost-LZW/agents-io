import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import { afterEach, describe, expect, it } from 'vitest';
import { ExecAgentTools, formatAgentTools } from '@agents-io/protocol';
import { keepAgentTools } from '../src/agent-tools.js';
import { loadExecutorHarnessModules } from '../src/config.js';
import {
  AGY_HOOKS_GROUP,
  codexHookTrustHash,
  installSessionHook,
  sessionHookCommand,
  sessionHookFile,
  sessionHookHomesOfProviders,
  SessionHooks,
  writeSessionHookScript,
} from '../src/session-hooks.js';
import { parseToml } from '../src/toml.js';
import { tmp } from './helpers.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});
function base(prefix: string): string {
  const d = tmp(prefix);
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

const SID = '0f1e2d3c-4b5a-4987-8765-43210fedcba9';

describe('the session hook script', () => {
  const run = (script: string, args: string[], input: string) => spawnSync('/bin/sh', [script, ...args], { input, encoding: 'utf8', env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } });

  it('writes which session its harness runs and the processes above it, prints nothing for Claude Code and Codex and {} for agy', () => {
    const b = base('aio-hook-script-');
    const script = writeSessionHookScript(join(b, 'state'));
    const records = join(b, 'state', 'session-hooks', 'records');
    expect(statSync(script).mode & 0o111).not.toBe(0);

    const claude = run(script, ['claude-code'], JSON.stringify({ session_id: SID, transcript_path: '/x/y.jsonl', cwd: '/w', hook_event_name: 'SessionStart', source: 'clear' }));
    expect(claude.status).toBe(0);
    expect(claude.stdout).toBe('');
    const rec = JSON.parse(readFileSync(join(records, `claude-code.${SID}.json`), 'utf8'));
    expect(rec).toMatchObject({ v: 1, harness: 'claude-code', event: 'SessionStart', source: 'clear', session: SID });
    // Its parent first: the process that ran it (here this test's node).
    expect(rec.pids[0]).toBe(process.pid);
    expect(typeof rec.at).toBe('number');

    // agy: answered at once, the conversation taken, a prompt never kept; a large input is drained.
    const agy = run(script, ['agy', 'PreInvocation'], JSON.stringify({ conversationId: SID.replace('0f', 'aa'), lastUserInput: `secret "conversationId":"${'x'.repeat(200_000)}"`, initialNumSteps: 3 }));
    expect(agy.status).toBe(0);
    expect(agy.stdout).toBe('{}\n');
    const a = readFileSync(join(records, `agy.${SID.replace('0f', 'aa')}.json`), 'utf8');
    expect(JSON.parse(a)).toMatchObject({ harness: 'agy', event: 'PreInvocation', session: SID.replace('0f', 'aa') });
    expect(a).not.toContain('secret');

    // Not a session id, not JSON, an unknown harness: nothing written, never a failure.
    for (const [args, input] of [
      [['codex'], JSON.stringify({ session_id: '../../etc/passwd', hook_event_name: 'SessionStart' })],
      [['codex'], 'not json'],
      [['other'], JSON.stringify({ session_id: SID })],
    ] as const) {
      const r = run(script, [...args], input);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('');
    }
    expect(readdirSync(records).sort()).toEqual([`agy.${SID.replace('0f', 'aa')}.json`, `claude-code.${SID}.json`]);

    // The command the harness runs never fails when the script is gone (a state directory removed).
    const gone = join(b, 'gone', 'aio-session-hook.sh');
    const agyGone = spawnSync('/bin/sh', ['-c', sessionHookCommand(gone, 'agy')], { input: '{}', encoding: 'utf8' });
    expect([agyGone.status, agyGone.stdout]).toEqual([0, '{}\n']);
    const codexGone = spawnSync('/bin/sh', ['-c', sessionHookCommand(gone, 'codex')], { input: '{}', encoding: 'utf8' });
    expect([codexGone.status, codexGone.stdout]).toEqual([0, '']);
    // Present: the script runs (and agy gets one answer).
    const agyHere = spawnSync('/bin/sh', ['-c', sessionHookCommand(script, 'agy')], { input: JSON.stringify({ conversationId: SID }), encoding: 'utf8' });
    expect([agyHere.status, agyHere.stdout]).toEqual([0, '{}\n']);
  });
});

describe('the session hook in each harness home', () => {
  it("Claude Code: last among the SessionStart groups, other tools' hooks and keys kept, replaced not repeated, the file's indent kept", () => {
    const b = base('aio-hook-claude-');
    const dir = join(b, '.claude');
    mkdirSync(dir);
    const file = join(dir, 'settings.json');
    const other = { hooks: [{ type: 'command', command: "bash '/h/.claude/hooks/herdr-agent-state.sh' session", timeout: 10 }] };
    writeFileSync(file, JSON.stringify({ model: 'opus', hooks: { SessionStart: [other], Stop: [other] }, env: { A: '1' } }, null, 4) + '\n');
    const cmd = sessionHookCommand('/s/aio-session-hook.sh', 'claude-code');
    expect(installSessionHook({ harness: 'claude-code', hook: 'claude-code', configDir: dir }, '/s/aio-session-hook.sh')).toBe(true);
    const text = readFileSync(file, 'utf8');
    expect(text.split('\n')[1]).toMatch(/^ {4}"model"/);
    const doc = JSON.parse(text);
    expect(Object.keys(doc)).toEqual(['model', 'hooks', 'env']);
    expect(doc.hooks.Stop).toEqual([other]);
    expect(doc.hooks.SessionStart).toEqual([other, { hooks: [{ type: 'command', command: cmd, timeout: 10 }] }]);
    // The file as it was is kept beside it.
    expect(JSON.parse(readFileSync(`${file}.aio-bak`, 'utf8')).hooks.SessionStart).toEqual([other]);
    // Again: nothing to do, the file untouched.
    const before = statSync(file).mtimeMs;
    expect(installSessionHook({ harness: 'claude-code', hook: 'claude-code', configDir: dir }, '/s/aio-session-hook.sh')).toBe(false);
    expect(statSync(file).mtimeMs).toBe(before);
    // Another tool's group after ours; then the script moved: ours replaced in its place, once, nothing else moves.
    const later = { hooks: [{ type: 'command', command: '/later/hook', timeout: 5 }] };
    const cur = JSON.parse(readFileSync(file, 'utf8'));
    cur.hooks.SessionStart.push(later);
    writeFileSync(file, JSON.stringify(cur, null, 4) + '\n');
    expect(installSessionHook({ harness: 'claude-code', hook: 'claude-code', configDir: dir }, '/t/aio-session-hook.sh')).toBe(true);
    const moved = JSON.parse(readFileSync(file, 'utf8')).hooks.SessionStart;
    expect(moved).toEqual([other, { hooks: [{ type: 'command', command: sessionHookCommand('/t/aio-session-hook.sh', 'claude-code'), timeout: 10 }] }, later]);
    // A link that does not resolve (a volume not mounted) is left alone, still a link.
    const linked = join(b, 'linked');
    mkdirSync(linked);
    symlinkSync(join(b, 'unmounted', 'settings.json'), join(linked, 'settings.json'));
    expect(() => installSessionHook({ harness: 'claude-code', hook: 'claude-code', configDir: linked }, '/s/aio-session-hook.sh')).toThrow(/does not resolve/);
    expect(lstatSync(join(linked, 'settings.json')).isSymbolicLink()).toBe(true);
    // A settings file that is not JSON is left alone.
    writeFileSync(file, '{ not json');
    expect(() => installSessionHook({ harness: 'claude-code', hook: 'claude-code', configDir: dir }, '/s/aio-session-hook.sh')).toThrow(/not JSON: left alone/);
    expect(readFileSync(file, 'utf8')).toBe('{ not json');
  });

  it("Codex: hooks.json SessionStart after herdr's, and trusted in config.toml with the hash Codex computes", () => {
    // Codex's own formula (sha256 of the sorted JSON of the normalized handler), as codex-cli 0.175 wrote it for a herdr hook.
    expect(codexHookTrustHash("bash '/home/u/.codex/herdr-agent-state.sh' session")).toBe('sha256:bd6dee135aa2ae00871391e760e85c996333f94228e926ecfa38e070db46605b');
    const b = base('aio-hook-codex-');
    const home = join(b, 'codex');
    mkdirSync(home);
    const herdr = { hooks: [{ command: `bash '${home}/herdr-agent-state.sh' session`, timeout: 10, type: 'command' }] };
    writeFileSync(join(home, 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [herdr] } }, null, 2));
    const toml = [
      'model = "gpt-5.5"',
      '',
      '[hooks.state]',
      '',
      `[hooks.state."${home}/hooks.json:session_start:0:0"]`,
      'trusted_hash = "sha256:aaaa"',
      '',
      '[mcp_servers.x]',
      'command = "x"',
      '',
    ].join('\n');
    writeFileSync(join(home, 'config.toml'), toml);
    const script = '/s/aio-session-hook.sh';
    expect(installSessionHook({ harness: 'codex', hook: 'codex', configDir: home }, script)).toBe(true);
    const hooks = JSON.parse(readFileSync(join(home, 'hooks.json'), 'utf8'));
    const cmd = sessionHookCommand(script, 'codex');
    expect(hooks.hooks.SessionStart).toEqual([herdr, { hooks: [{ type: 'command', command: cmd, timeout: 10 }] }]);
    const text = readFileSync(join(home, 'config.toml'), 'utf8');
    expect(text.startsWith(toml)).toBe(true);
    expect(readFileSync(join(home, 'config.toml.aio-bak'), 'utf8')).toBe(toml);
    const parsed = parseToml(text) as { model: string; mcp_servers: unknown; hooks: { state: Record<string, { trusted_hash: string }> } };
    expect(parsed.hooks.state[`${home}/hooks.json:session_start:1:0`]?.trusted_hash).toBe(codexHookTrustHash(cmd));
    expect(parsed.hooks.state[`${home}/hooks.json:session_start:0:0`]?.trusted_hash).toBe('sha256:aaaa');
    expect(parsed.model).toBe('gpt-5.5');
    expect(installSessionHook({ harness: 'codex', hook: 'codex', configDir: home }, script)).toBe(false);
    // The script moved: the hook replaced in its place, its trust replaced in place.
    expect(installSessionHook({ harness: 'codex', hook: 'codex', configDir: home }, '/t/aio-session-hook.sh')).toBe(true);
    const again = readFileSync(join(home, 'config.toml'), 'utf8');
    expect(again.match(/session_start:1:0/g)).toHaveLength(1);
    expect((parseToml(again) as typeof parsed).hooks.state[`${home}/hooks.json:session_start:1:0`]?.trusted_hash).toBe(codexHookTrustHash(sessionHookCommand('/t/aio-session-hook.sh', 'codex')));
    // A config.toml that does not read, or keeps hooks.state in another form, is never written, and the hook is not put
    // where Codex would not trust it.
    const fresh = join(b, 'codex2');
    mkdirSync(fresh);
    for (const bad of ['model = \n', 'hooks.state = { }\n', '[hooks]\nstate = { }\n', `[hooks.state]\n"${fresh}/hooks.json:session_start:0:0" = { trusted_hash = "x" }\n`]) {
      writeFileSync(join(fresh, 'config.toml'), bad);
      expect(() => installSessionHook({ harness: 'codex', hook: 'codex', configDir: fresh }, script)).toThrow(/left alone/);
      expect(readFileSync(join(fresh, 'config.toml'), 'utf8')).toBe(bad);
      expect(readdirSync(fresh).sort()).toEqual(['config.toml']);
    }
  });

  it("agy: one hooks.json for its config dir and its data dir, a group of ours beside the others'", () => {
    const b = base('aio-hook-agy-');
    const gemini = join(b, '.gemini');
    mkdirSync(join(gemini, 'config'), { recursive: true });
    mkdirSync(join(gemini, 'antigravity-cli'));
    expect(sessionHookFile({ hook: 'agy', configDir: join(gemini, 'config') })).toBe(join(gemini, 'config', 'hooks.json'));
    expect(sessionHookFile({ hook: 'agy', configDir: join(gemini, 'antigravity-cli') })).toBe(join(gemini, 'config', 'hooks.json'));
    const persona = { PreInvocation: [{ command: '/p/bin hook --agy PreInvocation', timeout: 5, type: 'command' }] };
    writeFileSync(join(gemini, 'config', 'hooks.json'), JSON.stringify({ persona }, null, 2) + '\n');
    expect(installSessionHook({ harness: 'agy', hook: 'agy', configDir: join(gemini, 'antigravity-cli') }, '/s/aio-session-hook.sh')).toBe(true);
    const doc = JSON.parse(readFileSync(join(gemini, 'config', 'hooks.json'), 'utf8'));
    expect(doc.persona).toEqual(persona);
    expect(doc[AGY_HOOKS_GROUP]).toEqual({ PreInvocation: [{ command: sessionHookCommand('/s/aio-session-hook.sh', 'agy'), timeout: 5, type: 'command' }] });
    expect(installSessionHook({ harness: 'agy', hook: 'agy', configDir: join(gemini, 'config') }, '/s/aio-session-hook.sh')).toBe(false);
  });

  it("the executor's start puts it in every home of the skill's plan and the providers', says so per home, and leaves another user's home alone", async () => {
    const b = base('aio-hook-keep-');
    const home = join(b, 'home');
    const stateDir = join(b, 'state');
    const binDir = join(b, 'bin');
    const codexEnv = join(b, 'codex-env');
    for (const d of [home, stateDir, binDir, codexEnv, join(home, '.claude'), join(home, '.gemini', 'config')]) mkdirSync(d, { recursive: true });
    const configPath = join(b, 'config.json');
    writeFileSync(configPath, JSON.stringify({ hosts: {}, harnesses: {} }));
    const env = { HOME: home, XDG_STATE_HOME: join(b, 'xdg-state'), XDG_CONFIG_HOME: join(b, 'xdg-config'), PATH: binDir, CODEX_HOME: codexEnv };
    const hooks = new SessionHooks({ stateDir });
    const logs: string[] = [];
    const r = await keepAgentTools({ stateDir, configPath, env, log: (l, m) => void logs.push(`${l} ${m}`), readLoginPath: async () => binDir, sessionHooks: hooks });
    expect(Value.Check(ExecAgentTools, r)).toBe(true);
    expect(r.sessionHooks?.script).toBe(join(stateDir, 'session-hooks', 'aio-session-hook.sh'));
    const byFile = new Map(r.sessionHooks!.homes.map((h) => [h.file, h]));
    expect(byFile.get(join(home, '.claude', 'settings.json'))).toMatchObject({ harness: 'claude-code', state: 'installed' });
    expect(byFile.get(join(codexEnv, 'hooks.json'))).toMatchObject({ harness: 'codex', state: 'installed' });
    expect(byFile.get(join(home, '.gemini', 'config', 'hooks.json'))).toMatchObject({ harness: 'agy', state: 'installed' });
    expect(formatAgentTools(r)).toMatch(/; session hooks: 3 homes: 0 current, 3 installed/);
    expect(logs.some((l) => l.startsWith('info session hooks: installed'))).toBe(true);
    expect(hooks.recordsDir).toBe(join(stateDir, 'session-hooks', 'records'));

    // A provider's home not seen yet gets it; agy's data dir is the same hooks file as its config dir: already done.
    const modules = await loadExecutorHarnessModules();
    const added = join(b, 'claude-added');
    mkdirSync(added);
    const decided = hooks.ensure(sessionHookHomesOfProviders([{ kind: 'claude-code', homeAbs: added }, { kind: 'agy', homeAbs: join(home, '.gemini', 'antigravity-cli') }], modules));
    expect(decided).toEqual([expect.objectContaining({ configDir: added, state: 'installed' })]);

    // Another user's home: not applicable, untouched.
    const theirs = join(b, 'theirs');
    mkdirSync(theirs);
    const other = new SessionHooks({ stateDir, uid: (process.getuid?.() ?? 0) + 1 });
    expect(other.ensure([{ harness: 'claude-code', hook: 'claude-code', configDir: theirs }])).toEqual([expect.objectContaining({ state: 'not_applicable' })]);
    expect(readdirSync(theirs)).toEqual([]);
  });
});
