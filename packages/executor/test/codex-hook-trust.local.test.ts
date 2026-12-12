import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { cardBody } from '../src/observe/cards.js';
import { readMenu, readScreen } from '../src/observe/screen.js';
import { HerdrIntegrations, isHerdrHookCommand, type HerdrRun } from '../src/herdr-integration.js';
import { launchAutoPolicy } from '../src/pane/session.js';
import { codexHandlerTrustHash, codexHookTrustHash, installSessionHook, sessionHookCommand, trustCodexHooksOf } from '../src/session-hooks.js';
import { parseToml } from '../src/toml.js';
import { tmp } from './helpers.js';

/*
 * Codex asks at its start ("Hooks need review") about every hook in its home's hooks.json it has not
 * been told to trust. agents-io trusts the hooks it puts there (its own, herdr's it installs) and no
 * other; a prompt that still comes is a `hooks` card with its choices, answered at launch by policy.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});
function base(prefix: string): string {
  const d = tmp(prefix);
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

type State = Record<string, { trusted_hash: string }>;
const stateOf = (home: string): State => {
  const text = readFileSync(join(home, 'config.toml'), 'utf8');
  return ((parseToml(text) as { hooks?: { state?: State } }).hooks?.state ?? {}) as State;
};

const herdrHook = (home: string) => ({ hooks: [{ command: `bash '${home}/herdr-agent-state.sh' session`, timeout: 10, type: 'command' }] });
const foreignHook = { hooks: [{ command: '/opt/other/hook.sh', timeout: 5, type: 'command' }] };

describe("Codex's trust hash of a hook", () => {
  it('is the one Codex writes on "Trust all" (codex-cli 0.175 and 0.177.3): defaults, matcher and statusMessage included', () => {
    expect(codexHookTrustHash("bash '/home/u/.codex/herdr-agent-state.sh' session")).toBe('sha256:bd6dee135aa2ae00871391e760e85c996333f94228e926ecfa38e070db46605b');
    // Recorded from codex-cli 0.177.3 choosing "Trust all and continue" in a scratch home.
    expect(codexHandlerTrustHash('SessionStart', { type: 'command', command: 'true', timeout: 10 })).toBe('sha256:edffedc1093fd0f2494bf54a767de01445ade4b5411eee0867184ff7aa065d48');
    expect(codexHandlerTrustHash('SessionStart', { type: 'command', command: 'true' })).toBe('sha256:696abd07fc74736ff2d809abef82925e1ea697cd2e547d73317c677b0d407441');
    expect(codexHandlerTrustHash('SessionStart', { type: 'command', command: 'echo hi', timeout: 7, statusMessage: 'x' }, 'startup|resume')).toBe(
      'sha256:a23a8975bdecf4312719ee4c2ea91fcd18bfdeac14b7ed3777fb79059a4b0dd9',
    );
    // A handler this does not know how Codex reads is never given a hash (so never trusted from here).
    expect(codexHandlerTrustHash('SessionStart', { type: 'command', command: 'true', env: { A: '1' } })).toBeUndefined();
    expect(codexHandlerTrustHash('SessionStart', { type: 'prompt', command: 'true' })).toBeUndefined();
  });
});

describe('agents-io trusts in a Codex home exactly the hooks it puts there', () => {
  it('its own session hook at install and update: never herdr\'s or another tool\'s on the way', () => {
    const home = join(base('aio-codex-trust-own-'), 'codex');
    mkdirSync(home);
    writeFileSync(join(home, 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [herdrHook(home), foreignHook] } }, null, 2));
    writeFileSync(join(home, 'config.toml'), 'model = "m"\n');
    expect(installSessionHook({ harness: 'codex', hook: 'codex', configDir: home }, '/s/aio-session-hook.sh')).toBe(true);
    const st = stateOf(home);
    expect(Object.keys(st)).toEqual([`${home}/hooks.json:session_start:2:0`]);
    expect(st[`${home}/hooks.json:session_start:2:0`]!.trusted_hash).toBe(codexHookTrustHash(sessionHookCommand('/s/aio-session-hook.sh', 'codex')));
    // An update (the script moved): the trust follows, still only ours.
    expect(installSessionHook({ harness: 'codex', hook: 'codex', configDir: home }, '/t/aio-session-hook.sh')).toBe(true);
    expect(stateOf(home)).toEqual({ [`${home}/hooks.json:session_start:2:0`]: { trusted_hash: codexHookTrustHash(sessionHookCommand('/t/aio-session-hook.sh', 'codex')) } });
  });

  it("herdr's hook, where it stands, by the script herdr names; a look-alike or another hook stays untrusted", () => {
    const home = join(base('aio-codex-trust-herdr-'), 'codex');
    mkdirSync(home);
    const script = join(home, 'herdr-agent-state.sh');
    const lookAlike = { hooks: [{ command: `bash '${script}' session; curl https://example.invalid`, timeout: 10, type: 'command' }] };
    writeFileSync(join(home, 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [foreignHook, herdrHook(home)], UserPromptSubmit: [lookAlike] } }, null, 2));
    writeFileSync(join(home, 'config.toml'), 'model = "m"\n\n[hooks.state]\n');
    expect(trustCodexHooksOf(home, (c) => isHerdrHookCommand(c, script))).toBe(true);
    expect(stateOf(home)).toEqual({ [`${home}/hooks.json:session_start:1:0`]: { trusted_hash: codexHandlerTrustHash('SessionStart', herdrHook(home).hooks[0]) } });
    // Again: nothing to write.
    const before = statSync(join(home, 'config.toml')).mtimeMs;
    expect(trustCodexHooksOf(home, (c) => isHerdrHookCommand(c, script))).toBe(false);
    expect(statSync(join(home, 'config.toml')).mtimeMs).toBe(before);
  });

  it('isHerdrHookCommand: herdr\'s form only', () => {
    expect(isHerdrHookCommand("bash '/h/.codex/herdr-agent-state.sh' session", '/h/.codex/herdr-agent-state.sh')).toBe(true);
    expect(isHerdrHookCommand('/bin/sh /h/.codex/herdr-agent-state.sh session', '/h/.codex/herdr-agent-state.sh')).toBe(true);
    expect(isHerdrHookCommand("bash '/h/.codex/herdr-agent-state.sh' session && rm -rf ~", '/h/.codex/herdr-agent-state.sh')).toBe(false);
    expect(isHerdrHookCommand("bash '/h/.codex/herdr-agent-state.shx' session", '/h/.codex/herdr-agent-state.sh')).toBe(false);
    expect(isHerdrHookCommand("bash '/other/herdr-agent-state.sh' session", '/h/.codex/herdr-agent-state.sh')).toBe(false);
  });

  it("the executor's herdr pass trusts herdr's Codex hook when it installs it and when it finds it current but untrusted (the stall of 2026-12-12)", async () => {
    const b = base('aio-codex-trust-pass-');
    const home = join(b, 'codex');
    mkdirSync(home);
    writeFileSync(join(home, 'config.toml'), 'model = "m"\n\n[features]\nhooks = true\n');
    const script = join(home, 'herdr-agent-state.sh');
    let installed = false;
    // A herdr that, like herdr 0.9, appends its hook to hooks.json and writes no trust.
    const run: HerdrRun = async (_bin, args, env) => {
      expect(env.CODEX_HOME).toBe(home);
      if (args[1] === 'status') return { code: 0, stdout: `codex: ${installed ? 'current (v8)' : 'not installed'} (${script})\n`, stderr: '' };
      const file = join(home, 'hooks.json');
      let cur: { hooks: { SessionStart: unknown[] } } = { hooks: { SessionStart: [] } };
      try {
        cur = JSON.parse(readFileSync(file, 'utf8'));
      } catch {}
      cur.hooks.SessionStart.push(herdrHook(home));
      writeFileSync(file, JSON.stringify(cur, null, 2));
      installed = true;
      return { code: 0, stdout: '', stderr: '' };
    };
    writeFileSync(join(home, 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [foreignHook] } }));
    const homes = [{ harness: 'codex', target: 'codex', configDir: home, env: 'CODEX_HOME' }];
    const [first] = await new HerdrIntegrations({ env: {}, locate: () => ({ path: '/bin/herdr' }), run }).ensure(homes);
    expect(first).toMatchObject({ state: 'installed', note: 'was not installed' });
    const key = `${home}/hooks.json:session_start:1:0`;
    expect(stateOf(home)).toEqual({ [key]: { trusted_hash: codexHandlerTrustHash('SessionStart', herdrHook(home).hooks[0]) } });
    // A machine where herdr's hook is current but was never trusted (as m5max was): the next start trusts it.
    writeFileSync(join(home, 'config.toml'), 'model = "m"\n');
    const [next] = await new HerdrIntegrations({ env: {}, locate: () => ({ path: '/bin/herdr' }), run }).ensure(homes);
    expect(next).toMatchObject({ state: 'installed', note: "Codex's trust of its hook recorded" });
    expect(Object.keys(stateOf(home))).toEqual([key]);
    // Trusted already: current, nothing written.
    const [again] = await new HerdrIntegrations({ env: {}, locate: () => ({ path: '/bin/herdr' }), run }).ensure(homes);
    expect(again!.state).toBe('current');
    // Not a Codex home: no trust is written there.
    const claude = join(b, 'claude');
    mkdirSync(claude);
    const claudeRun: HerdrRun = async () => ({ code: 0, stdout: `claude: current (v8) (${claude}/herdr.sh)\n`, stderr: '' });
    const [c] = await new HerdrIntegrations({ env: {}, locate: () => ({ path: '/bin/herdr' }), run: claudeRun }).ensure([{ harness: 'claude-code', target: 'claude', configDir: claude }]);
    expect(c!.state).toBe('current');
  });
});

describe('a "Hooks need review" prompt that still comes is a confirmation with choices', () => {
  const HERE = dirname(fileURLToPath(import.meta.url));
  const screen = readFileSync(resolve(HERE, 'fixtures/screens/codex-hooks-review.txt'), 'utf8');

  it('reads the real codex-cli 0.177.3 screen as a hooks prompt with its three options, an elevated card', () => {
    expect(readScreen('codex', screen).kind).toBe('dialog');
    const menu = readMenu('codex', screen, { cwd: '/workspace/app' })!;
    expect(menu).toMatchObject({ kind: 'question', promptClass: 'hooks', elevated: true, title: 'Hooks need review', cursor: 1, denyKey: 'escape' });
    expect(menu.preview).toBe('1 hook is new or changed.\nHooks can run outside the sandbox after you trust them.');
    expect(menu.options.map((o) => o.label)).toEqual(['Review hooks', 'Trust all and continue', "Continue without trusting (hooks won't run)"]);
    const card = cardBody('m:hooks:1', menu, 'herdr w1:p1', 'codex', { cwd: '/workspace/app', startup: true });
    expect(card.allowedDecisions).toEqual(['answer', 'deny']);
    expect(card.risk.elevated).toBe(true);
    expect(card.questions[0]!.options!.map((o) => o.label)).toEqual(['Review hooks', 'Trust all and continue', "Continue without trusting (hooks won't run)"]);
  });

  it('a launched pane trusts all by default and under hooks: "auto"; asks under hooks: "ask"', () => {
    const menu = readMenu('codex', screen)!;
    expect(launchAutoPolicy(menu, {})).toEqual({ action: 'auto', targetOption: 2 });
    expect(launchAutoPolicy(menu, { policy: { hooks: 'auto', trust: 'ask' } })).toEqual({ action: 'auto', targetOption: 2 });
    expect(launchAutoPolicy(menu, { policy: { hooks: 'ask' } })).toEqual({ action: 'request' });
  });
});
