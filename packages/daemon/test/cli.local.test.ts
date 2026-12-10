import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { FakeTurnScript } from '@agents-io/testkit';
import { faultRequest, parseCli, parseEnvPairs, replayRequest, runRequest, socketOf } from '../src/cli.js';
import { ConfigError, configTable } from '@agents-io/kernel';
import { resolveConfig } from '../src/defaults.js';
import { cli } from './cli-helpers.js';
import { daemon, tmp } from './helpers.js';

const ctx = (dir: string) => ({ env: {}, baseDir: dir, cwd: dir });

describe('config: agents and bindings', () => {
  it('without agents: one `default` agent on the default instance, and the owners default table', () => {
    const c = resolveConfig({ policy: { owners: ['lark-bot:ou_1'] } }, ctx('/tmp'));
    expect(c.agents).toEqual({ default: { name: 'default', harness: 'claude-code', mode: 'interactive', tools: false, configured: false } }); // tools off by default (decision 13)
    expect(c.defaultAgent).toBe('default');
    const t = configTable(c)!;
    expect(t.bindings.map((b) => b.id)).toContain('default:owner-dm');
    expect(t.identities).toEqual([{ channel: 'lark-bot', channelUserId: 'ou_1', principal: 'lark-bot:ou_1', labels: ['owner'] }]);
  });

  it('named agents: paths resolved, the default is the first interactive one, instructions read', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'exec.md'), 'be terse');
    const c = resolveConfig(
      { agents: { exec: { harness: 'claude-code', mode: 'task', instructionsFile: 'exec.md', cwd: 'w' }, chat: { harness: 'claude-code', model: 'opus', tools: false } } },
      ctx(dir),
    );
    expect(c.defaultAgent).toBe('chat');
    expect(c.agents.exec).toMatchObject({ mode: 'task', instructions: 'be terse', cwd: join(dir, 'w'), configured: true, tools: false }); // the outputTools default (off)
    expect(c.agents.chat).toMatchObject({ mode: 'interactive', model: 'opus', tools: false });
    // Without bindings the owners table targets the default agent.
    expect(configTable(c)!.bindings.every((b) => b.agent === 'chat')).toBe(true);
  });
});

describe('cli arguments', () => {
  it('parses run requests: env pairs, cwd resolved, observe routes, timeout; errors are usage errors (exit 2)', () => {
    const a = parseCli(['run', '--agent', 'exec', '--run-id', 'r1', '--cwd', 'sub', '--env', 'A=1', '--env', 'B=x=y', '--timeout', '2m', '--observe', '{"channel":"c","account":"a","conversationId":"o"}', '--', 'do', 'the', 'thing']);
    expect(runRequest(a, '/base')).toEqual({
      runId: 'r1',
      agent: 'exec',
      input: [{ type: 'text', text: 'do the thing' }],
      cwd: '/base/sub',
      env: { A: '1', B: 'x=y' },
      observe: { routes: [{ channel: 'c', account: 'a', conversationId: 'o' }] },
      timeoutMs: 120_000,
    });
    expect(runRequest(parseCli(['run', '--agent', 'e', '--', 'x'])).runId).toMatch(/^run_/);
    expect(runRequest(parseCli(['run', '--agent', 'e', '--preset', 'fast', '--model', 'm', '--effort', 'high', '--profile', 'bypass', '--input-id', 'in-1', '--correlation', 'job 7', '--', 'x']))).toMatchObject({
      overrides: { preset: 'fast', model: 'm', effort: 'high', profile: 'bypass' },
      inputId: 'in-1',
      correlation: 'job 7',
    });
    expect(runRequest(parseCli(['run', '--agent', 'e', '--', 'x']))).not.toHaveProperty('overrides');
    expect(() => runRequest(parseCli(['run', '--', 'x']))).toThrow(/--agent is required/);
    expect(() => runRequest(parseCli(['run', '--agent', 'e']))).toThrow(/no instruction/);
    expect(() => parseEnvPairs(['NOEQ'])).toThrow(ConfigError);
    expect(() => parseEnvPairs(['1A=2'])).toThrow(ConfigError);
    expect(() => parseCli(['tail', '--bogus'])).toThrow(ConfigError);
    expect(() => parseCli(['tail', '--from', 'x'])).toThrow(/cursor number/);
  });

  it('--socket / $AIO_SOCKET pick the daemon without loading a config', async () => {
    expect(await socketOf(parseCli(['tail', '--socket', '/x/aio.sock']))).toBe('/x/aio.sock');
    expect(await socketOf(parseCli(['tail']), { AIO_SOCKET: '/y/aio.sock' })).toBe('/y/aio.sock');
  });

  it('`aio tui-bridge` runs the bridge the Claude Code kind adds (`HarnessModule.cli`), which its terminal UI starts: outside one it says so and exits 2', async () => {
    const saved = { url: process.env.AIO_TUI_URL, session: process.env.AIO_TUI_SESSION };
    delete process.env.AIO_TUI_URL;
    delete process.env.AIO_TUI_SESSION;
    try {
      const r = await cli(['tui-bridge']);
      expect(r.code).toBe(2);
      expect(r.err).toContain('[agents-io bridge] AIO_TUI_URL / AIO_TUI_SESSION missing; started outside `aio tui`?');
    } finally {
      if (saved.url !== undefined) process.env.AIO_TUI_URL = saved.url;
      if (saved.session !== undefined) process.env.AIO_TUI_SESSION = saved.session;
    }
    expect((await cli(['no-such-command'])).code).toBe(2);
  });

  it('`aio e2e` moved out of the daemon: it names `pnpm e2e` and `aio-e2e` and exits 2', async () => {
    const r = await cli(['e2e', '--only', 'a']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('pnpm e2e');
    expect(r.err).toContain('aio-e2e');
    expect(r.out).toBe('');
  });

  it('`aio --config <path> secret ...` strips the first `secret` positional even after global flags and preserves a secret named `secret`', async () => {
    const dir = tmp();
    const cfgPath = join(dir, 'aio.config.json');
    const secretsDir = join(dir, 'secrets');
    writeFileSync(cfgPath, JSON.stringify({ dataDir: dir }));
    const { runSecretCli } = await import('@agents-io/protocol');
    const { SecretStore } = await import('@agents-io/protocol');
    new SecretStore(secretsDir).set('secret', 's3cr3t');
    // Leading `--config` before `secret` must work with both `cli` (`main`).
    const listed = await cli(['--config', cfgPath, 'secret', 'list', '--json']);
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.out)).toEqual({ dir: secretsDir, secrets: ['secret'] });
    const rmRes = await cli(['--config', cfgPath, 'secret', 'rm', 'secret']);
    expect(rmRes.code).toBe(0);
    const listedAfter = await cli(['--config', cfgPath, 'secret', 'list', '--json']);
    expect(listedAfter.code).toBe(0);
    expect(JSON.parse(listedAfter.out)).toEqual({ dir: secretsDir, secrets: [] });
    expect(typeof runSecretCli).toBe('function');
  });

  it('`aio --help` lists `preflight` under `aio host` and `aio pane`', async () => {
    const res = await cli(['--help']);
    expect(res.code).toBe(0);
    expect(res.out).toMatch(/aio host\s+.*preflight/);
    expect(res.out).toContain('aio pane');
  });
});

describe('aio replay / aio fault (test hooks)', () => {
  it('replay: --input (or the first argument) and an optional positive --times', () => {
    expect(replayRequest(parseCli(['replay', '--input', 'in_abc']))).toEqual({ inputId: 'in_abc' });
    expect(replayRequest(parseCli(['replay', 'in_abc', '--times', '2']))).toEqual({ inputId: 'in_abc', times: 2 });
    expect(() => replayRequest(parseCli(['replay']))).toThrow(ConfigError);
    expect(() => parseCli(['replay', '--input', 'x', '--times', '0'])).toThrow(ConfigError);
  });

  it('fault: list by default; drop-response needs --channel and --next; clear', () => {
    expect(faultRequest(parseCli(['fault']))).toEqual({ action: 'list' });
    expect(faultRequest(parseCli(['fault', 'clear']))).toEqual({ action: 'clear' });
    expect(faultRequest(parseCli(['fault', 'drop-response', '--channel', 'lark-bot', '--next', '1']))).toEqual({ action: 'drop-response', channel: 'lark-bot', next: 1 });
    expect(faultRequest(parseCli(['fault', 'drop-response', '--channel', 'lark-bot', '--account', 'helper', '--next', '3']))).toEqual({ action: 'drop-response', channel: 'lark-bot', account: 'helper', next: 3 });
    expect(faultRequest(parseCli(['fault', 'drop-response', '--channel', 'lark-bot', '--conversation', 'oc_x', '--next', '1']))).toEqual({ action: 'drop-response', channel: 'lark-bot', conversation: 'oc_x', next: 1 });
    expect(() => faultRequest(parseCli(['fault', 'drop-response', '--next', '1']))).toThrow(ConfigError);
    expect(() => faultRequest(parseCli(['fault', 'drop-response', '--channel', 'lark-bot']))).toThrow(ConfigError);
    expect(() => faultRequest(parseCli(['fault', 'nope']))).toThrow(ConfigError);
    expect(() => parseCli(['fault', 'drop-response', '--channel', 'x', '--next', '-1'])).toThrow(ConfigError);
  });
});

describe('aio input --wait', () => {
  const echo: FakeTurnScript = async (t) => {
    const text = t.inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');
    t.emit({ t: 'text.snapshot', text: `echo: ${text}`, final: true }, { audience: 'answer' });
  };

  it('prints the answer and exits 0 when the turn completes', async () => {
    const w = await daemon({ script: echo });
    const r = await cli(['input', '--socket', w.config.socketPath, '--wait', 'hello']);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/new_turn\n/);
    expect(r.out).toContain('echo: hello\n');
  });

  it('an input that never starts a turn (input.rejected) ends the wait with exit 1 and the reason, not a hang', async () => {
    const w = await daemon({ script: echo, policy: { plan: async () => Promise.reject(new Error('no harness here')) } });
    const r = await cli(['input', '--socket', w.config.socketPath, '--wait', '--timeout', '20s', 'hello']);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/rejected: start_failed: .*no harness here/);
  });
});
