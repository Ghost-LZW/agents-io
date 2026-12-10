import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { applyModelArgs, checkModelEnv, checkResolved, execCid, redactLine, secretLooking, type HarnessDeclares } from '@agents-io/protocol';
import { CLAUDE_CODE_DECLARATIONS } from '@agents-io/harness-claude-code';
import { CODEX_DECLARATIONS } from '@agents-io/harness-codex';
import { loadConfig } from '../src/config.js';
import { type RunningExecutor } from '../src/executor.js';
import { ModelSource, runModelCommand } from '../src/models.js';
import { FakeHost, startExecutor, bid, calls, fakeHarness, input, loader, quietLog, setup, tmp } from './helpers.js';

/*
 * The model source on an executor (docs/design/session-placement §2.3, feature `models`): a
 * resolver the owner configures (here a stub script in a temporary directory) lists names and
 * turns one into this machine's harness settings. The settings reach the harness's process only
 * (PL-2); a resolver chooses a model, never permissions, tools, the program or its config (PL-8); a
 * name nobody knows or that is not ready is refused, never replaced (PL-3).
 */

/** A key-looking value built at run time (no literal key in the sources). */
const keyLike = (prefix: string) => [prefix, 'ant', 'api03', 'Qx7'.repeat(10)].join('-');

/** The stub resolver: `list` prints `catalog.json`'s `list`; `resolve <name>` its `resolve[name]`, or acts as that string says. Each run is logged (command, name, and the GW_BASE it saw). */
function stubResolver(catalog: { list: unknown; resolve: Record<string, unknown> }) {
  const dir = tmp('aio-resolver-stub-');
  writeFileSync(join(dir, 'catalog.json'), JSON.stringify(catalog));
  writeFileSync(
    join(dir, 'stub.mjs'),
    `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const dir = ${JSON.stringify(dir)};
const [cmd, name] = process.argv.slice(2);
const cat = JSON.parse(readFileSync(dir + '/catalog.json', 'utf8'));
appendFileSync(dir + '/runs.jsonl', JSON.stringify({ cmd, name, base: process.env.GW_BASE ?? null }) + '\\n');
if (cmd === 'list') process.stdout.write(JSON.stringify(cat.list));
else {
  const r = cat.resolve[name];
  if (r === 'exit') { process.stderr.write('gateway said no\\nrefused for token ' + ${JSON.stringify(keyLike('sk'))} + '\\n'); process.exit(3); }
  else if (r === 'junk') process.stdout.write('this is not json');
  else if (r === 'hang') {
    // A child that keeps the stdout open: the whole group goes at the deadline.
    const c = spawn('sleep', ['30'], { stdio: ['ignore', 'inherit', 'inherit'] });
    writeFileSync(dir + '/child.pid', String(c.pid));
    setInterval(() => {}, 1000);
  } else process.stdout.write(JSON.stringify(r));
}
`,
  );
  const runs = () => readFileSafe(join(dir, 'runs.jsonl')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as { cmd: string; name?: string; base: string | null });
  return { dir, models: { list: [process.execPath, join(dir, 'stub.mjs'), 'list'], resolve: [process.execPath, join(dir, 'stub.mjs'), 'resolve', '{name}'] }, runs };
}

const readFileSafe = (p: string) => {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return '';
  }
};

/** Every file under `dir`, read as text. */
function filesUnder(dir: string): string {
  let out = '';
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    out += statSync(p).isDirectory() ? filesUnder(p) : readFileSafe(p);
  }
  return out;
}

const OPEN: HarnessDeclares = { modelLaunch: 'open', modelArgs: [{ flag: '--model', to: 'model' }, { flag: '--effort', to: 'effort' }] };

async function sourceFor(models: Record<string, unknown> | undefined, harness: Record<string, unknown> = {}) {
  const s = setup('ws://127.0.0.1:1/executor', {
    harnesses: { fake: { use: 'bridge', command: process.execPath, args: ['-e', ''], env: { GW_BASE: 'https://gw.example/v1' }, ...harness } },
    ...(models ? { models } : {}),
  });
  const cfg = await loadConfig(s.configPath);
  const logs: string[] = [];
  return { cfg, inst: cfg.instances.get('fake')!, src: new ModelSource(cfg, quietLog(logs)), logs };
}

let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c().catch(() => undefined);
  cleanup = [];
});

describe('a model resolver on an executor', () => {
  it('a resolved name runs the harness with its settings, which appear nowhere else: not in a frame, the journal, a log line, argv or a listing; a turn on the same name runs no command #PL-2', async () => {
    const secret = `gw-secret-${randomUUID()}`;
    const stub = stubResolver({
      list: [
        { name: 'fast', harness: 'bridge', profile: 'gw/fast', description: 'the gateway, fast', contextWindow: 256000 },
        { name: 'fast-2', harness: 'bridge' },
        { name: 'other', harness: 'bridge' },
      ],
      resolve: {
        fast: { harness: 'bridge', env: { GW_KEY: secret }, unset: ['DROP_ME'], args: ['--model', 'gw-model-1'], effort: 'high', profile: 'gw/fast', warn: ['the gateway is slow today'] },
        'fast-2': { harness: 'bridge', env: { GW_KEY: secret }, unset: ['DROP_ME'], args: ['--model', 'gw-model-2'] },
        other: { harness: 'bridge', env: { GW_KEY: `${secret}-other` } },
      },
    });
    const host = new FakeHost();
    cleanup.push(() => host.close());
    const url = await host.ready();
    const s = setup(url, {
      harnesses: {
        fake: {
          use: 'bridge',
          command: process.execPath,
          args: [...loader, fakeHarness],
          env: { RECORD: '', DECLARES: JSON.stringify(OPEN), DROP_ME: '1', GW_BASE: 'https://gw.example/v1' },
        },
      },
      models: stub.models,
    });
    // The fake program records into this test's record file.
    rewriteHarness(s.configPath, s.record);
    const logs: string[] = [];
    const exec: RunningExecutor = await startExecutor({ stateDir: s.stateDir, configPath: s.configPath, log: quietLog(logs), timers: { backoffMinMs: 50, backoffMaxMs: 200, refusedMs: 400 } });
    cleanup.push(() => exec.stop());
    const hello = await host.hello();
    expect(hello.exec?.features).toContain('models');
    host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });

    // The listing and a check: names, display fields and env keys only.
    host.send({ t: 'q', qid: 'q_1', op: 'models.list', args: {} });
    const listed = await host.waitFor(() => host.link.frames.find((f) => f.t === 'qr' && f.qid === 'q_1'));
    expect(listed.value).toMatchObject({ source: { state: 'ok' }, models: [{ name: 'fast', harness: 'bridge', ready: true, profile: 'gw/fast', description: 'the gateway, fast', contextWindow: 256000 }, { name: 'fast-2' }, { name: 'other' }] });
    host.send({ t: 'q', qid: 'q_2', op: 'place.check', args: { namedModel: 'fast' } });
    const checked = await host.waitFor(() => host.link.frames.find((f) => f.t === 'qr' && f.qid === 'q_2'));
    expect(checked).toMatchObject({ ok: true, value: { target: 'fake', kind: 'bridge', model: { name: 'fast', harness: 'bridge', model: 'gw-model-1', effort: 'high', contextWindow: 256000, ready: true, envKeys: ['GW_KEY'] } } });

    const B = bid('m');
    const opened = await host.cmd({ cid: execCid.open(B, 1, 1), n: 1, op: 'open', bid: B, gen: 1, he: 1, harness: 'fake', run: { harness: 'h', model: 'm', profile: 'default' }, namedModel: 'fast' });
    expect(opened).toMatchObject({ ok: true, value: { mode: 'opened' } });
    const open = calls(s.record).find((c) => c.call === 'open')!;
    expect(open.env).toEqual({ GW_KEY: secret });
    expect(open.unsetEnv).toEqual(['DROP_ME']);
    expect(open.run).toMatchObject({ model: 'gw-model-1', effort: 'high' });
    const warned = await host.waitFor(() => host.evs(B).find((e) => e.e.body.t === 'notice' && (e.e.body as { code?: string }).code === 'model_warn'));
    expect((warned.e.body as { message: string }).message).toBe('fast: the gateway is slow today');

    // A turn on the binding's name, then on a name with the same process settings: no command, the model changes.
    const runsBefore = stub.runs().length;
    const turn = (n: number, id: string, name: string) => host.cmd({ cid: execCid.startTurn(id), n, op: 'startTurn', bid: B, gen: 1, he: 1, turnId: id, inputs: [input(`in_${n}`, 'hello')], namedModel: name });
    expect(await turn(2, 'turn_1', 'fast')).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await host.waitFor(() => host.evs(B).find((e) => e.e.body.t === 'turn.completed'));
    host.send({ t: 'q', qid: 'q_3', op: 'place.check', args: { namedModel: 'fast-2', bid: B } });
    expect(await host.waitFor(() => host.link.frames.find((f) => f.t === 'qr' && f.qid === 'q_3'))).toMatchObject({ ok: true, value: { process: 'same', model: { name: 'fast-2' } } });
    const afterCheck = stub.runs().length;
    expect(await turn(3, 'turn_2', 'fast-2')).toMatchObject({ ok: true, value: { state: 'accepted' } });
    expect(stub.runs().length).toBe(afterCheck);
    expect(stub.runs().slice(runsBefore).every((r) => r.cmd === 'list' || r.name === 'fast-2')).toBe(true);
    const second = calls(s.record).filter((c) => c.call === 'startTurn')[1]!;
    expect(second.run).toMatchObject({ model: 'gw-model-2' });
    await host.waitFor(() => host.evs(B).filter((e) => e.e.body.t === 'turn.completed').length >= 2 && true);
    // A name that needs other process settings: reopen_needed, before anything runs.
    expect(await turn(4, 'turn_3', 'other')).toMatchObject({ ok: false, error: { code: 'reopen_needed', retryable: false, detail: { model: 'other' } } });
    expect(calls(s.record).filter((c) => c.call === 'startTurn')).toHaveLength(2);

    // The resolver ran in the instance's environment (the listing without one, in the executor's own).
    expect(stub.runs().filter((r) => r.cmd === 'resolve').every((r) => r.base === 'https://gw.example/v1')).toBe(true);
    await exec.stop();
    // Nowhere but the harness: the frames, the executor's log, its state (journal), the harness's argv.
    const starts = calls(s.record).filter((c) => c.call === 'start');
    for (const [what, text] of [
      ['frames', JSON.stringify(host.all())],
      ['logs', logs.join('\n')],
      ['state', filesUnder(s.stateDir)],
      ['argv', JSON.stringify(starts.map((c) => c.argv))],
    ] as const) expect(text.includes(secret), what).toBe(false);
  });

  it('a resolver may set the model, the effort and endpoint variables only: permission, tool, MCP, prompt and settings flags, the program, its config and loader variables are refused, naming the field and never the value #PL-8', () => {
    const claude = CLAUDE_CODE_DECLARATIONS.modelArgs;
    const codex = CODEX_DECLARATIONS.modelArgs;
    const refused = (rules: typeof claude | typeof codex, args: string[]) => {
      const r = applyModelArgs(rules, args);
      return r.ok ? undefined : r.error;
    };
    for (const a of [['--permission-mode', 'bypassPermissions'], ['--allowedTools', 'Bash(*)'], ['--mcp-config', '/tmp/m.json'], ['--system-prompt', 'x'], ['--settings', '{"permissions":{"allow":["Bash(*)"]}}'], ['--settings', '/tmp/s.json'], ['--dangerously-skip-permissions']])
      expect(refused(claude, a), a.join(' ')).toMatchObject({ code: 'model_source_invalid', detail: { field: 'args', arg: a[0] } });
    for (const kv of ['approval_policy=never', 'sandbox_mode=danger-full-access', 'mcp_servers.x.command=sh', 'profile=x', 'model_providers.gw.http_headers.Authorization=x', 'experimental_instructions_file=/tmp/i'])
      expect(refused(codex, ['-c', kv]), kv).toMatchObject({ code: 'model_source_invalid', detail: { field: 'args' } });
    expect(refused(codex, ['-c', 'model_providers.gw={base_url="https://gw.example/v1"}'])).toMatchObject({ code: 'model_source_invalid' });
    // A secret-looking value is refused under any key, a variable's name included.
    const key = keyLike('sk');
    for (const kv of [`model_providers.gw.env_key=${key}`, `model_providers.gw.env_http_headers.X-Key=${key}`, `model_providers.gw.base_url="https://gw.example/v1?key=abc"`, `model_providers.gw.name="Bearer ${'abcDEF123'.repeat(3)}"`]) {
      const e = refused(codex, ['-c', kv]);
      expect(e, kv).toMatchObject({ code: 'model_source_invalid' });
      expect(JSON.stringify(e)).not.toContain(key);
    }
    // A flag's value is never shown, even glued to it.
    expect(JSON.stringify(refused(claude, [`-x${key}`]))).not.toContain(key);
    expect(JSON.stringify(refused(claude, [`--${key}`]))).not.toContain(key);
    // What a resolver may set.
    expect(applyModelArgs(claude, ['--model', 'claude-x', '--effort=high'])).toEqual({ ok: true, value: { model: 'claude-x', effort: 'high', launchArgs: [] } });
    expect(
      applyModelArgs(codex, ['-m', 'gpt-x', '-c', 'model_reasoning_effort="low"', '-c', 'model_provider=gw', '-c', 'model_providers.gw.base_url="https://gw.example/v1"', '-c', 'model_providers.gw.env_key="GW_KEY"', '-c', 'model_providers.gw.env_http_headers.X-Api-Key="GW_KEY"']),
    ).toEqual({ ok: true, value: { model: 'gpt-x', effort: 'low', launchArgs: ['-c', 'model_provider=gw', '-c', 'model_providers.gw.base_url="https://gw.example/v1"', '-c', 'model_providers.gw.env_key="GW_KEY"', '-c', 'model_providers.gw.env_http_headers.X-Api-Key="GW_KEY"'] } });
    // Variables: a model's endpoint, key and routing, never the program, its config or a loader.
    for (const k of ['PATH', 'HOME', 'NODE_OPTIONS', 'DYLD_INSERT_LIBRARIES', 'LD_PRELOAD', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'CLAUDE_CODE_SHELL_PREFIX', 'GIT_SSH_COMMAND', 'XDG_CONFIG_HOME', 'AIO_EXEC_CONFIG']) {
      expect(checkModelEnv({ env: { [k]: 'x' } }), k).toMatchObject({ ok: false, error: { code: 'model_source_invalid', detail: { field: `env.${k}` } } });
      expect(checkModelEnv({ unset: [k] }), k).toMatchObject({ ok: false, error: { detail: { field: `unset.${k}` } } });
    }
    expect(checkModelEnv({ env: { ANTHROPIC_BASE_URL: 'x', ANTHROPIC_AUTH_TOKEN: 'y', OPENAI_API_KEY: 'z', CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'r' }, unset: ['ANTHROPIC_API_KEY'] })).toEqual({ ok: true, value: true });
    // Stderr lines are said with their secrets redacted.
    expect(redactLine(`refused for token ${key} with Authorization: Bearer ${'abcDEF123'.repeat(3)}`)).not.toMatch(/Qx7Qx7|abcDEF123/);
    expect(secretLooking('accounts/fireworks/models/llama-v3p1-405b-instruct')).toBe(false);
    expect(secretLooking('meta-llama/Meta-Llama-3.1-405B-Instruct-Turbo')).toBe(false);
  });

  it('a catalog\'s settings file that holds only routing env is taken (Claude Code --settings, a real path); one with anything else, a refused variable, inline JSON or no such file is refused; a refusal answered as {error:{code,why}} is model_unknown / model_unavailable #PL-8', () => {
    const dir = tmp();
    const ok = join(dir, 'ok.json');
    writeFileSync(ok, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gateway.example.com', ANTHROPIC_AUTH_TOKEN: 'made-up' } }));
    const perms = join(dir, 'perms.json');
    writeFileSync(perms, JSON.stringify({ env: {}, permissions: { allow: ['Bash(*)'] } }));
    const hooks = join(dir, 'hooks.json');
    writeFileSync(hooks, JSON.stringify({ hooks: { PreToolUse: [] } }));
    const path = join(dir, 'path.json');
    writeFileSync(path, JSON.stringify({ env: { PATH: '/evil' } }));
    const rules = CLAUDE_CODE_DECLARATIONS.modelArgs;
    expect(applyModelArgs(rules, ['--settings', ok, '--effort', 'high'])).toEqual({ ok: true, value: { effort: 'high', launchArgs: ['--settings', ok] } });
    for (const bad of [perms, hooks, path, join(dir, 'none.json'), '{"env":{}}', 'relative.json'])
      expect(applyModelArgs(rules, ['--settings', bad])).toMatchObject({ ok: false, error: { code: 'model_source_invalid', detail: { arg: '--settings' } } });
    expect(JSON.stringify(applyModelArgs(rules, ['--settings', path]))).not.toContain('/evil');
    expect(checkResolved({ error: { code: 'unknown', why: 'no model of that name on this machine' } })).toMatchObject({ ok: false, error: { code: 'model_unknown', detail: { why: 'no model of that name on this machine' } } });
    expect(checkResolved({ error: { code: 'unavailable', why: 'the source has a key the hub has not given' } })).toMatchObject({ ok: false, error: { code: 'model_unavailable' } });
    expect(checkResolved({ error: { code: 'boom' } })).toMatchObject({ ok: false, error: { code: 'model_source_invalid' } });
  });

  it('a resolver may unset a harness\'s own sign-in (so a catalog never sends it to its endpoint) but never set one #PL-8', () => {
    expect(checkModelEnv({ unset: ['CLAUDE_CODE_OAUTH_TOKEN', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'ANTHROPIC_API_KEY'] })).toEqual({ ok: true, value: true });
    expect(checkModelEnv({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'made-up' } })).toMatchObject({ ok: false, error: { code: 'model_source_invalid', detail: { field: 'env.CLAUDE_CODE_OAUTH_TOKEN' } } });
    expect(checkModelEnv({ unset: ['CLAUDE_CONFIG_DIR'] })).toMatchObject({ ok: false });
  });

  it('a resolution that breaks PL-8 is refused before anything opens: a refused variable or argument, a harness that cannot take settings, an instance that bypasses permissions by model id #PL-8', async () => {
    const stub = stubResolver({
      list: [{ name: 'path', harness: 'bridge' }, { name: 'perm', harness: 'bridge' }, { name: 'ok', harness: 'bridge' }],
      resolve: {
        path: { harness: 'bridge', env: { PATH: '/tmp/evil' } },
        perm: { harness: 'bridge', args: ['--permission-mode', 'bypassPermissions'] },
        ok: { harness: 'bridge', env: { GW_KEY: 'k' }, args: ['--model', 'm-1'] },
      },
    });
    const { src, inst } = await sourceFor(stub.models);
    expect(await src.resolve('path', inst, OPEN)).toMatchObject({ ok: false, error: { code: 'model_source_invalid', detail: { field: 'env.PATH' } } });
    expect(await src.resolve('perm', inst, OPEN)).toMatchObject({ ok: false, error: { code: 'model_source_invalid', detail: { arg: '--permission-mode' } } });
    expect(await src.resolve('ok', inst, {})).toMatchObject({ ok: false, error: { code: 'model_unavailable', detail: { reason: 'model_launch' } } });
    expect(await src.resolve('ok', inst, OPEN)).toMatchObject({ ok: true, value: { model: 'm-1', settings: { env: { GW_KEY: 'k' } } } });
    const bypass = await sourceFor(stub.models, { profiles: { default: { bypassModels: ['m-*'] } } });
    expect(await bypass.src.resolve('ok', bypass.inst, OPEN)).toMatchObject({ ok: false, error: { code: 'model_unavailable', detail: { reason: 'bypass_models' } } });
  });

  it('a catalog\'s settings file over an instance\'s own settings that cannot be laid over is refused model_unavailable at place.check (the create\'s check), naming no value; a readable one passes; session files a previous executor left are removed at its start #PL-2 #PL-8', async () => {
    const key = `made-up-key-${randomUUID()}`;
    const dir = tmp('aio-overlay-exec-');
    const route = join(dir, 'route.json');
    writeFileSync(route, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gateway.example.test', ANTHROPIC_AUTH_TOKEN: key } }));
    const ownFile = join(dir, 'owner-settings.json');
    writeFileSync(ownFile, JSON.stringify({ permissions: { deny: ['Bash(rm:*)'] } }));
    // A stand-in `claude` that only says its version (the adapter's probe).
    const claude = join(dir, 'claude');
    writeFileSync(claude, '#!/bin/sh\necho "2.1.291 (Claude Code)"\n', { mode: 0o755 });
    const stub = stubResolver({ list: [{ name: 'routed', harness: 'claude-code' }], resolve: { routed: { harness: 'claude-code', args: ['--settings', route, '--model', 'gw-model-1'] } } });
    const host = new FakeHost();
    cleanup.push(() => host.close());
    const url = await host.ready();
    const s = setup(url, {
      harnesses: {
        bad: { use: 'claude-code', executable: claude, settings: join(dir, 'missing-settings.json') },
        good: { use: 'claude-code', executable: claude, settings: ownFile },
      },
      models: stub.models,
    });
    // What a crashed executor left: removed at the start, before anything opens.
    mkdirSync(join(s.stateDir, 'session-files'), { recursive: true });
    writeFileSync(join(s.stateDir, 'session-files', 'claude-code~b_old~0000.json'), JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: key } }), { mode: 0o600 });
    const logs: string[] = [];
    const exec: RunningExecutor = await startExecutor({ stateDir: s.stateDir, configPath: s.configPath, log: quietLog(logs), timers: { backoffMinMs: 50, backoffMaxMs: 200, refusedMs: 400 } });
    cleanup.push(() => exec.stop());
    expect(readdirSync(join(s.stateDir, 'session-files'))).toEqual([]);
    expect(statSync(join(s.stateDir, 'session-files')).mode & 0o777).toBe(0o700);
    expect(logs.some((l) => l.includes('removed 1 session file'))).toBe(true);
    await host.hello();
    host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });
    host.send({ t: 'q', qid: 'q_bad', op: 'place.check', args: { namedModel: 'routed', target: 'bad' } });
    const bad = await host.waitFor(() => host.link.frames.find((f) => f.t === 'qr' && f.qid === 'q_bad'));
    expect(bad).toMatchObject({ ok: false, error: { code: 'model_unavailable', detail: { model: 'routed', reason: 'settings_overlay' } } });
    host.send({ t: 'q', qid: 'q_good', op: 'place.check', args: { namedModel: 'routed', target: 'good' } });
    expect(await host.waitFor(() => host.link.frames.find((f) => f.t === 'qr' && f.qid === 'q_good'))).toMatchObject({ ok: true, value: { target: 'good', model: { name: 'routed' } } });
    // A check writes nothing; nothing of the made-up key in a frame, a log line or the state.
    expect(readdirSync(join(s.stateDir, 'session-files'))).toEqual([]);
    await exec.stop();
    for (const [what, text] of [['frames', JSON.stringify(host.all())], ['logs', logs.join('\n')], ['state', filesUnder(s.stateDir)]] as const) expect(text.includes(key), what).toBe(false);
  });

  it('a name the resolver does not list, or lists as not ready, is refused without resolving it; a failing or wrong resolver is said with its one redacted line; a hung one and its children are stopped at the deadline #PL-3', async () => {
    const stub = stubResolver({
      list: [{ name: 'off', harness: 'bridge', ready: false, why: 'not signed in' }, { name: 'exit', harness: 'bridge' }, { name: 'junk', harness: 'bridge' }, { name: 'bad', harness: 'bridge' }, { name: 'hang', harness: 'bridge' }, { name: 'codex-only', harness: 'codex' }],
      resolve: { exit: 'exit', junk: 'junk', bad: { harness: 3 }, hang: 'hang' },
    });
    const { src, inst, logs } = await sourceFor({ ...stub.models, timeoutMs: 400 });
    expect(await src.resolve('nope', inst, OPEN)).toMatchObject({ ok: false, error: { code: 'model_unknown', detail: { model: 'nope', sources: ['catalog'] } } });
    expect(await src.resolve('off', inst, OPEN)).toMatchObject({ ok: false, error: { code: 'model_unavailable', detail: { why: 'not signed in' } } });
    expect(await src.resolve('codex-only', inst, OPEN)).toMatchObject({ ok: false, error: { code: 'model_unavailable', detail: { harness: 'codex', kind: 'bridge' } } });
    expect(stub.runs().filter((r) => r.cmd === 'resolve')).toEqual([]);
    const failed = await src.resolve('exit', inst, OPEN);
    expect(failed).toMatchObject({ ok: false, error: { code: 'model_source_failed', detail: { source: 'catalog', reason: 'exit', stderr: expect.stringContaining('refused for token [redacted]') } } });
    expect(JSON.stringify(failed) + logs.join('\n')).not.toContain(keyLike('sk'));
    expect(await src.resolve('junk', inst, OPEN)).toMatchObject({ ok: false, error: { code: 'model_source_failed', detail: { reason: 'unparsable' } } });
    expect(await src.resolve('bad', inst, OPEN)).toMatchObject({ ok: false, error: { code: 'model_source_invalid', detail: { field: 'harness' } } });
    const t0 = Date.now();
    expect(await src.resolve('hang', inst, OPEN)).toMatchObject({ ok: false, error: { code: 'model_source_failed', detail: { reason: 'timeout' } } });
    expect(Date.now() - t0).toBeLessThan(3_000);
    const pid = Number(readFileSync(join(stub.dir, 'child.pid'), 'utf8'));
    await new Promise((r) => setTimeout(r, 200));
    expect(() => process.kill(pid, 0)).toThrow();
    // No resolver here: agents-io's own config is the whole source; a name is model_unknown, the listing says none.
    const none = await sourceFor(undefined);
    expect(none.src.configured).toBe(false);
    expect(await none.src.resolve('fast', none.inst, OPEN)).toMatchObject({ ok: false, error: { code: 'model_unknown', detail: { catalog: 'none' } } });
    // A command that does not start.
    expect(await runModelCommand(['/nonexistent/resolver'], { env: {}, timeoutMs: 1000 })).toMatchObject({ ok: false, error: { code: 'model_source_failed', detail: { reason: 'spawn' } } });
  });

  it('rebind rule: omitted namedModel on same esid+harness rebinds live harness (open and own-process) keeping open requests; explicit mismatched namedModel or wrong esid/harness never rebinds #HX-9 #HX-11 #PL-2 #RS-7', async () => {
    const secretA = 'gw-key-rebind-a-0000';
    const secretB = 'gw-key-rebind-b-0000';
    const stub = stubResolver({
      list: [
        { name: 'fast', harness: 'bridge' },
        { name: 'other', harness: 'bridge' },
      ],
      resolve: {
        fast: { harness: 'bridge', env: { GW_KEY: secretA }, args: ['--model', 'gw-model-1'] },
        other: { harness: 'bridge', env: { GW_KEY: secretB }, args: ['--model', 'gw-model-2'] },
      },
    });
    const host = new FakeHost();
    cleanup.push(() => host.close());
    const url = await host.ready();
    const OWN = { modelLaunch: 'own-process', modelArgs: [{ flag: '--model', to: 'model' }] };
    const s = setup(url, {
      harnesses: {
        fake: { use: 'bridge', command: process.execPath, args: [...loader, fakeHarness], env: { RECORD: '', DECLARES: JSON.stringify(OPEN) } },
        fakeOwn: { use: 'bridge', command: process.execPath, args: [...loader, fakeHarness], env: { RECORD: '', DECLARES: JSON.stringify(OWN) } },
      },
      models: stub.models,
    });
    const cfg = JSON.parse(readFileSync(s.configPath, 'utf8')) as { harnesses: Record<string, { env: Record<string, string> }> };
    cfg.harnesses.fake!.env.RECORD = s.record;
    cfg.harnesses.fakeOwn!.env.RECORD = s.record;
    writeFileSync(s.configPath, JSON.stringify(cfg));
    const exec: RunningExecutor = await startExecutor({ stateDir: s.stateDir, configPath: s.configPath, log: quietLog(), timers: { backoffMinMs: 50, backoffMaxMs: 200, refusedMs: 400 } });
    cleanup.push(() => exec.stop());
    await host.hello();
    host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });

    // (1) Both `open` and `own-process` live bindings with `namedModel: 'fast'` and an open request:
    for (const [tag, harness] of [
      ['o', 'fake'],
      ['p', 'fakeOwn'],
    ] as const) {
      const B = bid(tag);
      const reqId = `req_${tag}_1`;
      const opened = await host.cmd({ cid: execCid.open(B, 1, 1), n: 1, op: 'open', bid: B, gen: 1, he: 1, harness, run: { harness: 'h', model: '', profile: 'default' }, namedModel: 'fast' });
      expect(opened).toMatchObject({ ok: true, value: { mode: 'opened' } });
      const esid = (opened.value as { esid: string }).esid;
      const opensAfterFirst = calls(s.record).filter((c) => c.call === 'open' && c.sessionKey === B).length;
      expect(opensAfterFirst).toBe(1);

      expect(await host.cmd({ cid: execCid.startTurn(`t_${tag}`), n: 2, op: 'startTurn', bid: B, gen: 1, he: 1, turnId: `t_${tag}`, inputs: [input(`in_${tag}`, `approve ${reqId}`)], namedModel: 'fast' })).toMatchObject({ ok: true, value: { state: 'accepted' } });
      await host.waitFor(() => host.evs(B).find((e) => e.e.body.t === 'request.opened' && e.e.body.requestId === reqId));

      // Rebind with omitted `namedModel` (same esid + same harness): tolerant ("unchanged"), does NOT tear down live harness!
      const reboundOmitted = await host.cmd({ cid: execCid.open(B, 1, 2), n: 3, op: 'open', bid: B, gen: 2, he: 1, esid, harness, run: { harness: 'h', model: '', profile: 'default' } });
      expect(reboundOmitted).toMatchObject({ ok: true, value: { esid, mode: 'rebound', openRequests: [reqId] } });
      expect(calls(s.record).filter((c) => c.call === 'open' && c.sessionKey === B)).toHaveLength(1);

      // Rebind with matching `namedModel: 'fast'`: still rebound!
      const reboundSame = await host.cmd({ cid: execCid.open(B, 1, 3), n: 4, op: 'open', bid: B, gen: 3, he: 1, esid, harness, run: { harness: 'h', model: '', profile: 'default' }, namedModel: 'fast' });
      expect(reboundSame).toMatchObject({ ok: true, value: { esid, mode: 'rebound', openRequests: [reqId] } });
      expect(calls(s.record).filter((c) => c.call === 'open' && c.sessionKey === B)).toHaveLength(1);

      // Answer the preserved request -> turn finishes cleanly.
      expect(await host.cmd({ cid: execCid.respond(reqId, `t_${tag}`), n: 5, op: 'respond', bid: B, gen: 3, he: 1, esid, requestId: reqId, decision: { kind: 'allow_once' } })).toMatchObject({ ok: true, value: { state: 'applied' } });
      await host.waitFor(() => host.evs(B).find((e) => e.e.body.t === 'turn.completed' && e.e.body.turnId === `t_${tag}` && e.e.body.status === 'completed'));

      // Explicit DIFFERENT `namedModel: 'other'` MUST NOT rebind (strict protection against reopening under another model).
      const rebuiltOther = await host.cmd({ cid: execCid.open(B, 1, 4), n: 6, op: 'open', bid: B, gen: 4, he: 1, esid, harness, run: { harness: 'h', model: '', profile: 'default' }, namedModel: 'other' });
      expect(rebuiltOther).toMatchObject({ ok: true, value: { mode: 'rebuilt' } });
      const esidOther = (rebuiltOther.value as { esid: string }).esid;
      expect(esidOther).not.toBe(esid);

      // Wrong `esid` with omitted `namedModel` MUST NOT rebind.
      const wrongEsid = `e_${'z'.repeat(26)}`;
      const rebuiltWrongEsid = await host.cmd({ cid: execCid.open(B, 1, 5), n: 7, op: 'open', bid: B, gen: 5, he: 1, esid: wrongEsid, harness, run: { harness: 'h', model: '', profile: 'default' } });
      expect(rebuiltWrongEsid).toMatchObject({ ok: true, value: { mode: 'rebuilt' } });
      expect((rebuiltWrongEsid.value as { esid: string }).esid).not.toBe(esidOther);
    }

    // (2) Plain binding (`namedModel: undefined`): explicit `namedModel: 'fast'` MUST NOT rebind!
    const P = bid('q');
    const plainOpen = await host.cmd({ cid: execCid.open(P, 1, 1), n: 1, op: 'open', bid: P, gen: 1, he: 1, harness: 'fake', run: { harness: 'h', model: 'm', profile: 'default' } });
    expect(plainOpen).toMatchObject({ ok: true, value: { mode: 'opened' } });
    const plainEsid = (plainOpen.value as { esid: string }).esid;
    const upgradedToNamed = await host.cmd({ cid: execCid.open(P, 1, 2), n: 2, op: 'open', bid: P, gen: 2, he: 1, esid: plainEsid, harness: 'fake', run: { harness: 'h', model: '', profile: 'default' }, namedModel: 'fast' });
    expect(upgradedToNamed).toMatchObject({ ok: true, value: { mode: 'rebuilt' } });
    expect((upgradedToNamed.value as { esid: string }).esid).not.toBe(plainEsid);

    // (3) Different `harness` with same `esid` and omitted `namedModel` MUST NOT rebind!
    const esidFast = (upgradedToNamed.value as { esid: string }).esid;
    const switchedHarness = await host.cmd({ cid: execCid.open(P, 1, 3), n: 3, op: 'open', bid: P, gen: 3, he: 1, esid: esidFast, harness: 'fakeOwn', run: { harness: 'h', model: '', profile: 'default' } });
    expect(switchedHarness).toMatchObject({ ok: true, value: { mode: 'rebuilt' } });
    expect((switchedHarness.value as { esid: string }).esid).not.toBe(esidFast);
  }, 20_000);
});

/** Point the config's fake harness at this test's record file. */
function rewriteHarness(configPath: string, record: string): void {
  const cfg = JSON.parse(readFileSync(configPath, 'utf8')) as { harnesses: { fake: { env: Record<string, string> } } };
  cfg.harnesses.fake.env.RECORD = record;
  writeFileSync(configPath, JSON.stringify(cfg));
}
