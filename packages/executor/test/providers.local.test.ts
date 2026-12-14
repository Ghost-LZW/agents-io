import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { keysOf, redactConfig, settingCategory, useScore, valuesOf, type RunSpec } from '@agents-io/protocol';
import { claudeCodeHarnessModule } from '@agents-io/harness-claude-code';
import { codexHarnessModule } from '@agents-io/harness-codex';
import type { Instance } from '../src/config.js';
import { withProvider } from '../src/open-args.js';
import { claudePaneCommand, codexPaneCommand } from '../src/pane/command.js';
import { askProvider, modelsFromBody, claudeKeychainService, claudeUsageOf, findCandidates, findProviders, providerLaunch, ProviderService } from '../src/providers.js';
import { parseToml } from '../src/toml.js';

/*
 * A machine's providers (decision 84): found from the files of a fake home (a gateway settings.json,
 * another settings file beside it, a subscription-like home, a Codex config with its model providers
 * and a profile, another launcher's harness passing --settings), their secrets shown as "set", their models asked
 * through the machine's proxy, and a session started with one getting exactly that home and file.
 */

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const s of servers.splice(0)) s.close();
});

const SECRET = 'sk-gw-0123456789abcdefABCDEF0123456789';

function fakeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'aio-prov-'));
  dirs.push(home);
  // ~/.claude: the subscription (a sign-in file, no endpoint).
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus', permissions: { defaultMode: 'acceptEdits' } }));
  writeFileSync(join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'oauth-token', subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x' } }));
  // ~/.config/claude: a gateway, and another settings file beside its own.
  mkdirSync(join(home, '.config', 'claude', 'projects'), { recursive: true });
  const gw = { env: { ANTHROPIC_BASE_URL: 'http://gateway.invalid', ANTHROPIC_AUTH_TOKEN: SECRET, CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: '1' }, model: 'gw-model-large[1m]', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'notify' }] }] } };
  writeFileSync(join(home, '.config', 'claude', 'settings.json'), JSON.stringify(gw));
  writeFileSync(join(home, '.config', 'claude', 'setting.json'), JSON.stringify({ ...gw, model: 'other-model' }));
  writeFileSync(join(home, '.config', 'claude', 'history.json'), JSON.stringify({ entries: [] }));
  // ~/.codex: ChatGPT sign-in, two gateways, a profile.
  mkdirSync(join(home, '.codex'), { recursive: true });
  writeFileSync(
    join(home, '.codex', 'config.toml'),
    ['model = "gpt-6.2-sol"', 'model_reasoning_effort = "medium"', '', '[model_providers.gateway]', 'name = "Gateway"', 'base_url = "http://gateway.invalid/v1"', 'env_key = "GATEWAY_KEY"', '', '[profiles.fast]', 'model = "gpt-fast"', 'model_provider = "gateway"', '', '[projects."/x"]', 'trust_level = "trusted"'].join('\n'),
  );
  writeFileSync(join(home, '.codex', 'auth.json'), JSON.stringify({ tokens: { id_token: 'x', access_token: 'y' } }));
  // Another launcher passes another file with --settings.
  mkdirSync(join(home, '.launch'), { recursive: true });
  writeFileSync(join(home, '.launch', 'config.json'), JSON.stringify({ harnesses: { claude: { kind: 'claude', cmd: 'claude -p', args: ['--settings', join(home, '.config', 'claude', 'setting.json')] } } }));
  return home;
}

const ctxOf = (home: string, env: Record<string, string> = {}) => ({ home, env: { HOME: home, PATH: process.env.PATH ?? '', ...env }, schemas: { 'claude-code': claudeCodeHarnessModule.settings } });

describe('provider effort menus', () => {
  it('keeps each visible Codex model’s options, default and order across pages even if usage is unavailable', async () => {
    const home = fakeHome();
    const exe = join(home, 'codex');
    writeFileSync(exe, `#!${process.execPath}
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', line => {
  const {method, id, params} = JSON.parse(line);
  if (!id) return;
  if (method === 'account/rateLimits/read') return console.log(JSON.stringify({id, error:{message:'no usage'}}));
  const result = method !== 'model/list' ? {} : !params.cursor ? {
    data:[
      {model:'current', isDefault:true, defaultReasoningEffort:'medium', supportedReasoningEfforts:[{reasoningEffort:'medium'},{reasoningEffort:'ultra'},{reasoningEffort:'persistent'}]},
      {model:'hidden', hidden:true}
    ], nextCursor:'next'
  } : {
    data:[{model:'other', supportedReasoningEfforts:['low','high','high',{},'future',''], defaultReasoningEffort:'bad'}],
    nextCursor:'next'
  };
  console.log(JSON.stringify({id, result}));
});
`, { mode: 0o755 });
    const p = findProviders(ctxOf(home, { PATH: home })).find(x => x.report.id === 'codex:~/.codex')!;
    expect((await askProvider(p)).models?.ids).toEqual([
      { id: 'current', isDefault: true, defaultEffort: 'medium', efforts: ['medium', 'ultra', 'persistent'] },
      { id: 'other', efforts: ['low', 'high', 'future'] },
    ]);
  });

  it('also accepts gateway effort metadata without inventing options for older endpoints', () => {
    expect(modelsFromBody(JSON.stringify({ data: [{id:'lite'}, {id:'large', supported_reasoning_efforts:[{reasoning_effort:'max'},'ultra'], default_reasoning_effort:'max'}] })))
      .toEqual([{id:'lite'}, {id:'large', efforts:['max','ultra'], defaultEffort:'max'}]);
  });
});

describe('findProviders', () => {
  it('finds each home with its settings files, the launchers that use them, and how each reaches models', () => {
    const home = fakeHome();
    const ps = findProviders(ctxOf(home));
    const ids = ps.map((p) => p.report.id);
    expect(ids).toEqual(expect.arrayContaining(['claude-code:~/.claude', 'claude-code:~/.config/claude', 'claude-code:~/.config/claude/setting.json', 'codex:~/.codex', 'codex:~/.codex#gateway', 'codex:~/.codex#profile:fast']));
    // Not settings-shaped: not a provider.
    expect(ids.some((i) => i.includes('history.json'))).toBe(false);
    const sub = ps.find((p) => p.report.id === 'claude-code:~/.claude')!.report;
    expect(sub).toMatchObject({ access: 'subscription', official: true, model: 'opus', keyFrom: 'oauth', file: '~/.claude/settings.json' });
    const gw = ps.find((p) => p.report.id === 'claude-code:~/.config/claude')!.report;
    expect(gw).toMatchObject({ access: 'gateway', baseUrl: 'http://gateway.invalid', model: 'gw-model-large[1m]', keyFrom: 'ANTHROPIC_AUTH_TOKEN' });
    // Its secret is "set", in the contents and the values; never the key.
    expect(JSON.stringify(gw)).not.toContain(SECRET);
    expect((gw.contents as { env: Record<string, string> }).env.ANTHROPIC_AUTH_TOKEN).toBe('set');
    expect(gw.values?.env?.ANTHROPIC_AUTH_TOKEN).toBe('set');
    expect(gw.values?.env?.ANTHROPIC_BASE_URL).toBe('http://gateway.invalid');
    expect(gw.values?.settings?.model).toBe('gw-model-large[1m]');
    const other = ps.find((p) => p.report.id === 'claude-code:~/.config/claude/setting.json')!.report;
    expect(other).toMatchObject({ file: '~/.config/claude/setting.json', also: ['~/.config/claude/settings.json'], model: 'other-model' });
    expect(other.via).toEqual(expect.arrayContaining(['found', 'launcher']));
    expect(other.usedBy).toContain('launch:claude');
    const chatgpt = ps.find((p) => p.report.id === 'codex:~/.codex')!.report;
    expect(chatgpt).toMatchObject({ access: 'subscription', modelProvider: 'openai', model: 'gpt-6.2-sol', effort: 'medium' });
    expect(ps.find((p) => p.report.id === 'codex:~/.codex#gateway')!.report).toMatchObject({ access: 'gateway', baseUrl: 'http://gateway.invalid/v1', keyFrom: 'GATEWAY_KEY', modelProvider: 'gateway' });
    expect(ps.find((p) => p.report.id === 'codex:~/.codex#profile:fast')!.report).toMatchObject({ profile: 'fast', modelProvider: 'gateway', model: 'gpt-fast' });
  });

  it('takes a settings file the owner adds by path, and lets it go again', () => {
    const home = fakeHome();
    mkdirSync(join(home, 'elsewhere'), { recursive: true });
    writeFileSync(join(home, 'elsewhere', 'work.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://work.example', ANTHROPIC_API_KEY: SECRET } }));
    const s = new ProviderService(() => ({ ...ctxOf(home), stateFile: join(home, 'state', 'providers.json') }));
    const r = s.add(join(home, 'elsewhere', 'work.json'));
    expect(r.ok).toBe(true);
    const p = s.find().find((x) => x.report.via.includes('added'))!;
    expect(p.report).toMatchObject({ id: 'claude-code:~/.claude+~/elsewhere/work.json', access: 'gateway', baseUrl: 'https://work.example' });
    expect(s.remove(p.report.id)).toEqual({ ok: true });
    expect(s.find().some((x) => x.report.via.includes('added'))).toBe(false);
    expect(s.add(join(home, 'nope.json')).ok).toBe(false);
  });

  it('shows only what the schema types as plainly harmless: every other string, and all a helper, a hook, a command or its arguments carry, "set"', () => {
    const home = fakeHome();
    const HEX = 'a3f9c27e5b8d14f60c9e2a7b3d58f1e4';
    mkdirSync(join(home, '.leaky'), { recursive: true });
    writeFileSync(
      join(home, '.leaky', 'settings.json'),
      JSON.stringify({
        apiKeyHelper: `echo ${HEX}`,
        env: { ANTHROPIC_BASE_URL: 'https://gw.example/v1', GATEWAY_PASS: 'hunter2-but-longer', ANTHROPIC_MODEL: 'gw-model-large[1m]', DISABLE_TELEMETRY: '1', HTTPS_PROXY: 'http://u:pw@proxy.example:8080', OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example/v1?token=abc' },
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `curl -H "X-Api-Key: ${HEX}" https://hooks.example` }] }] },
        statusLine: { type: 'command', command: 'status.sh' },
        mcpServers: { tool: { command: 'npx', args: ['tool-server', '--key', HEX], env: { TOOL_MODE: 'fast' }, url: 'https://mcp.example/sse' } },
        permissions: { defaultMode: 'plan', allow: ['Bash(git status)'] },
        includeCoAuthoredBy: false,
        cleanupPeriodDays: 30,
        model: 'opus',
      }),
    );
    mkdirSync(join(home, '.codexleak'), { recursive: true });
    writeFileSync(
      join(home, '.codexleak', 'config.toml'),
      ['model = "gpt-6.2-sol"', 'model_reasoning_effort = "high"', 'model_provider = "gw"', '', '[model_providers.gw]', 'base_url = "https://gw.example/v1"', 'env_key = "GW_KEY"', '', '[mcp_servers.search]', 'command = "search-mcp"', `args = ["--api-key", "${HEX}"]`, 'env = { SEARCH_REGION = "eu" }', '', '[profiles.deep]', 'model_reasoning_effort = "xhigh"'].join('\n'),
    );
    const base = ctxOf(home, { CLAUDE_CONFIG_DIR: join(home, '.leaky'), CODEX_HOME: join(home, '.codexleak') });
    const ps = findProviders({ ...base, schemas: { ...base.schemas, codex: codexHarnessModule.settings } });
    const cc = ps.find((p) => p.report.id === 'claude-code:~/.leaky')!.report;
    const cx = ps.find((p) => p.report.id === 'codex:~/.codexleak')!.report;
    for (const r of [cc, cx]) {
      const all = JSON.stringify(r);
      expect(all).not.toContain(HEX);
      for (const secret of ['hunter2', 'u:pw', 'token=abc', 'status.sh', 'tool-server', 'search-mcp', 'curl', 'Bash(git']) expect(all).not.toContain(secret);
    }
    const c = cc.contents as Record<string, any>;
    expect(c.apiKeyHelper).toBe('set');
    expect(c.env).toMatchObject({ ANTHROPIC_BASE_URL: 'https://gw.example/v1', GATEWAY_PASS: 'set', ANTHROPIC_MODEL: 'gw-model-large[1m]', DISABLE_TELEMETRY: '1', HTTPS_PROXY: 'set', OTEL_EXPORTER_OTLP_ENDPOINT: 'set' });
    expect(c.hooks.PreToolUse[0].hooks[0]).toEqual({ type: 'set', command: 'set' });
    expect(c.mcpServers.tool).toEqual({ command: 'set', args: ['set', 'set', 'set'], env: { TOOL_MODE: 'set' }, url: 'https://mcp.example/sse' });
    expect(c.permissions).toEqual({ defaultMode: 'plan', allow: ['set'] });
    expect(c).toMatchObject({ includeCoAuthoredBy: false, cleanupPeriodDays: 30, model: 'opus' });
    expect(cc.values?.env).toMatchObject({ GATEWAY_PASS: 'set', ANTHROPIC_BASE_URL: 'https://gw.example/v1' });
    expect(cc.values?.settings?.apiKeyHelper).toBe('set');
    const x = cx.contents as Record<string, any>;
    expect(x).toMatchObject({ model: 'gpt-6.2-sol', model_reasoning_effort: 'high', model_providers: { gw: { base_url: 'https://gw.example/v1', env_key: 'set' } }, profiles: { deep: { model_reasoning_effort: 'xhigh' } } });
    expect(x.mcp_servers.search).toEqual({ command: 'set', args: ['set', 'set'], env: { SEARCH_REGION: 'set' } });
  });

  it('says where a settings file stops reading, never what is written there', () => {
    const home = fakeHome();
    const HEX = 'a3f9c27e5b8d14f60c9e2a7b3d58f1e4';
    mkdirSync(join(home, '.brokenjson'), { recursive: true });
    writeFileSync(join(home, '.brokenjson', 'settings.json'), `{\n  "env": {\n    "ANTHROPIC_AUTH_TOKEN": "${HEX}" oops\n  }\n}`);
    mkdirSync(join(home, '.brokentoml'), { recursive: true });
    writeFileSync(join(home, '.brokentoml', 'config.toml'), `model = "x"\nkey = ${HEX}zz\n`);
    const ps = findProviders(ctxOf(home, { CLAUDE_CONFIG_DIR: join(home, '.brokenjson'), CODEX_HOME: join(home, '.brokentoml') }));
    const j = ps.find((p) => p.report.id === 'claude-code:~/.brokenjson')!.report.broken!;
    const t = ps.find((p) => p.report.id === 'codex:~/.brokentoml')!.report.broken!;
    expect(j).toMatch(/line 3, column \d+/);
    expect(t).toMatch(/line 2, column 7/);
    for (const b of [j, t]) {
      expect(b).not.toContain(HEX.slice(0, 8));
      expect(b).not.toContain('oops');
    }
  });

  it("takes a home whose settings.json links to another file of it, and that file given with --settings, as one provider: the home", () => {
    const home = fakeHome();
    const dir = join(home, '.config', 'claude');
    // The real case: settings.json -> setting.json, and a launcher and an instance passing --settings setting.json.
    unlinkSync(join(dir, 'settings.json'));
    symlinkSync('setting.json', join(dir, 'settings.json'));
    const ctx = { ...ctxOf(home), instances: [{ name: 'x', kind: 'claude-code', launch: { configDir: dir, settings: join(dir, 'setting.json') } }] };
    const ps = findProviders(ctx).filter((p) => p.report.home === '~/.config/claude');
    expect(ps.map((p) => p.report.id)).toEqual(['claude-code:~/.config/claude']);
    const r = ps[0]!.report;
    expect(r).toMatchObject({ file: '~/.config/claude/settings.json', fileTarget: '~/.config/claude/setting.json', model: 'other-model', access: 'gateway' });
    expect(r.also).toBeUndefined();
    expect(r.via).toEqual(expect.arrayContaining(['found', 'launcher', 'instance']));
    expect(r.usedBy).toEqual(expect.arrayContaining(['launch:claude', 'instance:x']));
    // Started with it: the home, never --settings (it is the home's own).
    const l = providerLaunch('claude-code:~/.config/claude', ctx)!;
    expect(l.launch.settingsFile).toBeUndefined();
    expect(l.launch.launch).toMatchObject({ configDir: realpathSync(dir), settings: undefined });
    // A plain file is no link: no fileTarget.
    expect(findProviders(ctxOf(home)).find((p) => p.report.id === 'claude-code:~/.claude')!.report.fileTarget).toBeUndefined();
  });

  it('marks the provider a session of each kind starts with when it names none: the first instance\'s launch, else the executor\'s variable, else the harness\'s own home', () => {
    const home = fakeHome();
    const defaults = (ctx: Parameters<typeof findProviders>[0]) => findProviders(ctx).filter((p) => p.report.default).map((p) => p.report.id).sort();
    expect(defaults(ctxOf(home))).toEqual(['claude-code:~/.claude', 'codex:~/.codex']);
    mkdirSync(join(home, '.codex-env'));
    writeFileSync(join(home, '.codex-env', 'config.toml'), 'model = "m"\n');
    expect(defaults(ctxOf(home, { CLAUDE_CONFIG_DIR: join(home, '.config', 'claude'), CODEX_HOME: join(home, '.codex-env') }))).toEqual(['claude-code:~/.config/claude', 'codex:~/.codex-env']);
    const instances = [
      { name: 'cc', kind: 'claude-code', launch: { configDir: join(home, '.config', 'claude'), settings: join(home, '.config', 'claude', 'setting.json') } },
      { name: 'cc2', kind: 'claude-code', launch: {} },
      { name: 'cx', kind: 'codex', launch: { codexHome: join(home, '.codex-env') } },
    ];
    expect(defaults({ ...ctxOf(home), instances })).toEqual(['claude-code:~/.config/claude/setting.json', 'codex:~/.codex-env']);
    // An instance with no home of its own starts with the executor's variable's home.
    expect(defaults({ ...ctxOf(home, { CLAUDE_CONFIG_DIR: join(home, '.config', 'claude') }), instances: [{ name: 'plain', kind: 'claude-code', launch: {} }] })).toEqual(['claude-code:~/.config/claude', 'codex:~/.codex']);
  });

  it('names the keychain item as Claude Code does: none for its own home, a hash of the path for another', () => {
    expect(claudeKeychainService('/h/.claude', true)).toBe('Claude Code-credentials');
    expect(claudeKeychainService('/h/.config/claude', false)).toMatch(/^Claude Code-credentials-[0-9a-f]{8}$/);
  });
});

describe('candidates', () => {
  /** A home with files that could be providers: an alias's --settings file, another Claude home, a settings file in ~/.config, another Codex home, a script's config dir. */
  function candidateHome(): string {
    const home = fakeHome();
    mkdirSync(join(home, 'work'));
    writeFileSync(join(home, 'work', 'claude-work.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://work.example', ANTHROPIC_AUTH_TOKEN: SECRET }, model: 'work-model' }));
    writeFileSync(
      join(home, '.zshrc'),
      [
        'export PATH="$HOME/bin:$PATH"',
        "alias cw='claude --settings ~/work/claude-work.json'",
        `alias cs="claude --settings=$HOME/.config/claude/setting.json"`,
        "alias dyn='claude --settings $WORK/x.json'",
        'cx() { CODEX_HOME=${HOME}/.codex-work codex "$@"; }',
      ].join('\n'),
    );
    mkdirSync(join(home, '.claude-work', 'projects'), { recursive: true });
    writeFileSync(join(home, '.claude-work', 'settings.json'), JSON.stringify({ model: 'sonnet' }));
    mkdirSync(join(home, '.config', 'foo'), { recursive: true });
    // Only its env names an endpoint: the stricter check would not take it.
    writeFileSync(join(home, '.config', 'foo', 'claude.json'), JSON.stringify({ name: 'foo', version: 2, env: { ANTHROPIC_BASE_URL: 'https://foo.example', ANTHROPIC_API_KEY: SECRET } }));
    writeFileSync(join(home, '.config', 'foo', 'package.json'), JSON.stringify({ name: 'foo', version: '1.0.0' }));
    mkdirSync(join(home, '.codex-work'));
    writeFileSync(join(home, '.codex-work', 'config.toml'), ['model = "gw-model"', 'model_provider = "gw"', '', '[model_providers.gw]', 'base_url = "https://gw.example/v1"', 'env_key = "WORK_KEY"'].join('\n'));
    mkdirSync(join(home, 'alt-claude'));
    writeFileSync(join(home, 'alt-claude', 'settings.json'), JSON.stringify({ model: 'haiku' }));
    mkdirSync(join(home, '.local', 'bin'), { recursive: true });
    writeFileSync(join(home, '.local', 'bin', 'claude-alt'), '#!/bin/sh\nexport CLAUDE_CONFIG_DIR="$HOME/alt-claude"\nexec claude "$@"\n', { mode: 0o755 });
    return home;
  }

  it('finds files and homes that are not providers yet, each described as it would be once added; none already a provider, no key', () => {
    const home = candidateHome();
    const ctx = ctxOf(home, { WORK_KEY: SECRET });
    const have = new Set(findProviders(ctx).map((p) => p.report.id));
    const cs = findCandidates(ctx);
    const by = (path: string) => cs.find((c) => c.path === path);
    expect(by('~/work/claude-work.json')).toMatchObject({ kind: 'claude-code', shape: 'settings-file', id: 'claude-code:~/.claude+~/work/claude-work.json', from: ['alias:cw@~/.zshrc'], access: 'gateway', baseUrl: 'https://work.example', model: 'work-model', keyFrom: 'ANTHROPIC_AUTH_TOKEN' });
    expect(by('~/.claude-work')).toMatchObject({ kind: 'claude-code', shape: 'config-home', id: 'claude-code:~/.claude-work', from: ['dir:~'], model: 'sonnet' });
    expect(by('~/.config/foo/claude.json')).toMatchObject({ kind: 'claude-code', shape: 'settings-file', from: ['dir:~/.config/foo'], baseUrl: 'https://foo.example', keyFrom: 'ANTHROPIC_API_KEY' });
    expect(by('~/.codex-work')).toMatchObject({ kind: 'codex', shape: 'config-home', id: 'codex:~/.codex-work', access: 'gateway', modelProvider: 'gw', keyFrom: 'WORK_KEY', baseUrl: 'https://gw.example/v1' });
    expect(by('~/.codex-work')!.from).toEqual(expect.arrayContaining(['dir:~', 'function:cx@~/.zshrc']));
    expect(by('~/alt-claude')).toMatchObject({ kind: 'claude-code', shape: 'config-home', from: ['script:~/.local/bin/claude-alt'], model: 'haiku' });
    // Not a candidate: a provider already (an alias passing a file that is one, ~/.codex), not settings-shaped, or dynamic.
    for (const c of cs) expect(have.has(c.id), c.id).toBe(false);
    expect(new Set(cs.map((c) => c.id)).size).toBe(cs.length);
    expect(cs.some((c) => /package\.json|setting\.json|\$WORK/.test(c.path) || c.path === '~/.codex')).toBe(false);
    expect(JSON.stringify(cs)).not.toContain(SECRET);
    expect(findCandidates(ctx, { kind: 'codex' }).map((c) => c.kind)).toEqual(['codex']);
  });

  it('a candidate added is a provider from then on, no longer a candidate; nothing is written by looking', () => {
    const home = candidateHome();
    const stateFile = join(home, 'state', 'providers.json');
    const s = new ProviderService(() => ({ ...ctxOf(home), stateFile }));
    const before = s.candidates().candidates;
    expect(() => readFileSync(stateFile)).toThrow();
    const c = before.find((x) => x.path === '~/.codex-work')!;
    const r = s.add(c.path);
    expect(r.ok && r.value.map((p) => p.id)).toEqual([c.id]);
    expect(s.find().some((p) => p.report.id === c.id)).toBe(true);
    expect(s.candidates().candidates.map((x) => x.path)).not.toContain('~/.codex-work');
    // A Claude home added by its path alone is a Claude home.
    const h = s.add('~/.claude-work');
    expect(h.ok && h.value.map((p) => p.id)).toEqual(['claude-code:~/.claude-work']);
  });
});

describe('asking a provider', () => {
  /** A forward proxy: answers any absolute-URI GET itself, so a request that went around it fails (gateway.invalid resolves nowhere). */
  async function proxy(answer: (url: string, headers: Record<string, string | string[] | undefined>) => unknown): Promise<{ url: string; seen: { url: string; auth?: string }[] }> {
    const seen: { url: string; auth?: string }[] = [];
    const s = createServer((req, res) => {
      // An absolute-form request, or one inside a CONNECT tunnel (origin-form, its host in Host).
      const url = (req.url ?? '').startsWith('http') ? (req.url ?? '') : `http://${req.headers.host}${req.url ?? ''}`;
      seen.push({ url, ...(typeof req.headers.authorization === 'string' ? { auth: req.headers.authorization } : {}) });
      res.setHeader('content-type', 'application/json');
      const a = answer(url, req.headers) as { __status?: number };
      if (typeof a?.__status === 'number') res.statusCode = a.__status;
      res.end(JSON.stringify(a));
    });
    s.on('connect', (_req, socket) => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      s.emit('connection', socket);
    });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const a = s.address() as { port: number };
    return { url: `http://127.0.0.1:${a.port}`, seen };
  }

  it("asks a gateway's models with that config's own key, through the machine's proxy", async () => {
    const home = fakeHome();
    const px = await proxy(() => ({ data: [{ id: 'gw-model-large', display_name: 'GW Large' }, { id: 'claude-opus-5-5' }] }));
    const p = findProviders(ctxOf(home, { HTTP_PROXY: px.url, NO_PROXY: '' })).find((x) => x.report.id === 'claude-code:~/.config/claude')!;
    const r = await askProvider(p);
    expect(r.models).toMatchObject({ state: 'ok', ids: [{ id: 'gw-model-large', name: 'GW Large' }, { id: 'claude-opus-5-5' }] });
    expect(px.seen).toEqual([{ url: 'http://gateway.invalid/v1/models?limit=1000', auth: `Bearer ${SECRET}` }]);
  });

  it("asks a Codex gateway with the key its env_key names", async () => {
    const home = fakeHome();
    const px = await proxy(() => ({ object: 'list', data: [{ id: 'gemini-3.8-flash-high' }] }));
    const p = findProviders(ctxOf(home, { HTTP_PROXY: px.url, NO_PROXY: 'localhost', GATEWAY_KEY: SECRET })).find((x) => x.report.id === 'codex:~/.codex#gateway')!;
    const r = await askProvider(p);
    expect(r.models.message).toBeUndefined();
    expect(r.models).toMatchObject({ state: 'ok', ids: [{ id: 'gemini-3.8-flash-high' }] });
    expect(px.seen[0]).toEqual({ url: 'http://gateway.invalid/v1/models', auth: `Bearer ${SECRET}` });
  });

  it("asks a Codex provider with the token its auth command prints, kept as Codex keeps it and asked again on a 401", async () => {
    const home = fakeHome();
    const TOKEN = 'tok-from-command-0123456789abcdef';
    const runs = join(home, 'auth-runs');
    // The command prints a new token each run (its run's number after it) and notes each run, with the cwd and a variable it got.
    writeFileSync(
      join(home, 'print-token'),
      `#!${process.execPath}\nconst fs = require('node:fs');\nfs.appendFileSync(${JSON.stringify(runs)}, JSON.stringify({ cwd: process.cwd(), region: process.env.GW_REGION ?? null, args: process.argv.slice(2) }) + '\\n');\nconst n = fs.readFileSync(${JSON.stringify(runs)}, 'utf8').trim().split('\\n').length;\nprocess.stdout.write('  ${TOKEN}-' + n + '\\n');\n`,
      { mode: 0o755 },
    );
    mkdirSync(join(home, '.codexcmd'), { recursive: true });
    writeFileSync(
      join(home, '.codexcmd', 'config.toml'),
      ['model_provider = "gw"', '', '[model_providers.gw]', 'name = "GW"', 'base_url = "http://gateway.invalid/v1"', 'wire_api = "responses"', 'query_params = { api-version = "2026-01-01" }', '', '[model_providers.gw.auth]', `command = "${join(home, 'print-token')}"`, 'args = ["--audience", "gw"]', 'timeout_ms = 4000', 'refresh_interval_ms = 600000'].join('\n'),
    );
    let refuse = false;
    const px = await proxy((_url, h) => (refuse && h.authorization === `Bearer ${TOKEN}-1` ? { __status: 401, error: { message: 'invalid or missing API key' } } : { object: 'list', data: [{ id: 'gw-model' }] }));
    const ctx = ctxOf(home, { HTTP_PROXY: px.url, NO_PROXY: 'localhost', CODEX_HOME: join(home, '.codexcmd'), GW_REGION: 'eu' });
    const p = findProviders({ ...ctx, schemas: { ...ctx.schemas, codex: codexHarnessModule.settings } }).find((x) => x.report.id === 'codex:~/.codexcmd')!;
    expect(p.report).toMatchObject({ access: 'gateway', keyFrom: 'auth command', baseUrl: 'http://gateway.invalid/v1' });
    expect(JSON.stringify(p.report)).not.toContain('--audience');
    const r = await askProvider(p);
    expect(r.models.message).toBeUndefined();
    expect(r.models).toMatchObject({ state: 'ok', ids: [{ id: 'gw-model' }], via: 'GET http://gateway.invalid/v1/models' });
    expect(px.seen[0]).toEqual({ url: 'http://gateway.invalid/v1/models?api-version=2026-01-01', auth: `Bearer ${TOKEN}-1` });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    const seen = readFileSync(runs, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { cwd: string; region: string | null; args: string[] });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ cwd: realpathSync(join(home, '.codexcmd')), region: 'eu', args: ['--audience', 'gw'] });
    // Within refresh_interval_ms the token is kept: no second run.
    await askProvider(p);
    expect(readFileSync(runs, 'utf8').trim().split('\n')).toHaveLength(1);
    // A 401 runs the command again, once, and asks with the new token.
    refuse = true;
    const again = await askProvider(p);
    expect(again.models).toMatchObject({ state: 'ok' });
    expect(readFileSync(runs, 'utf8').trim().split('\n')).toHaveLength(2);
    expect(px.seen.at(-1)?.auth).toBe(`Bearer ${TOKEN}-2`);
  });

  it('asks again when a file the provider is asked from changes, also its home\'s own settings under another file', async () => {
    const home = fakeHome();
    const px = await proxy(() => ({ data: [{ id: 'gw-model-large' }] }));
    // A settings file of its own in the gateway's home: its key and endpoint come from the home's settings.json beneath it.
    const dir = join(home, '.config', 'claude');
    const gw = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as { env: Record<string, string> };
    writeFileSync(join(dir, 'setting.json'), JSON.stringify({ model: 'other-model' }));
    const s = new ProviderService(() => ctxOf(home, { HTTP_PROXY: px.url, NO_PROXY: '' }));
    const id = 'claude-code:~/.config/claude/setting.json';
    const ask = async () => (await s.list({ id })).providers[0]!;
    expect((await ask()).models).toMatchObject({ state: 'ok' });
    await ask();
    expect(px.seen.map((x) => x.auth)).toEqual([`Bearer ${SECRET}`]);
    // The key in the home's own settings.json changes; the file the provider is named by does not.
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ ...gw, env: { ...gw.env, ANTHROPIC_AUTH_TOKEN: `${SECRET}-new` } }));
    utimesSync(join(dir, 'settings.json'), new Date(Date.now() + 5000), new Date(Date.now() + 5000));
    await ask();
    expect(px.seen.map((x) => x.auth)).toEqual([`Bearer ${SECRET}`, `Bearer ${SECRET}-new`]);
  });

  it('says how an auth command failed, never what it printed; takes experimental_bearer_token as written', async () => {
    const home = fakeHome();
    mkdirSync(join(home, '.codexbad'), { recursive: true });
    writeFileSync(join(home, '.codexbad', 'fail.sh'), '#!/bin/sh\necho half-a-token\necho "not signed in" >&2\nexit 3\n', { mode: 0o755 });
    writeFileSync(
      join(home, '.codexbad', 'config.toml'),
      ['model_provider = "bad"', '', '[model_providers.bad]', 'base_url = "http://gateway.invalid/v1"', '[model_providers.bad.auth]', 'command = "./fail.sh"', '', '[model_providers.fixed]', 'base_url = "http://gateway.invalid/v1"', `experimental_bearer_token = "${SECRET}"`].join('\n'),
    );
    const px = await proxy(() => ({ data: [{ id: 'm' }] }));
    const ps = findProviders(ctxOf(home, { HTTP_PROXY: px.url, NO_PROXY: 'localhost', CODEX_HOME: join(home, '.codexbad') }));
    const bad = await askProvider(ps.find((x) => x.report.id === 'codex:~/.codexbad')!);
    expect(bad.models).toMatchObject({ state: 'failed', message: 'the auth command `./fail.sh` exited with status 3: not signed in' });
    expect(JSON.stringify(bad)).not.toContain('half-a-token');
    expect(px.seen).toHaveLength(0);
    const fixed = ps.find((x) => x.report.id === 'codex:~/.codexbad#fixed')!;
    expect(fixed.report.keyFrom).toBe('experimental_bearer_token');
    expect(JSON.stringify(fixed.report)).not.toContain(SECRET);
    expect((await askProvider(fixed)).models).toMatchObject({ state: 'ok' });
    expect(px.seen[0]?.auth).toBe(`Bearer ${SECRET}`);
  });

  it("asks Claude Code itself for a subscription's menu, plan and usage (initialize, get_usage), with the home's environment", async () => {
    const home = fakeHome();
    // A claude that answers the two control requests as Claude Code does, and says which config dir and proxy it got.
    const bin = join(home, 'bin');
    mkdirSync(bin);
    const seen = join(home, 'seen.json');
    writeFileSync(
      join(bin, 'claude'),
      `#!${process.execPath}
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), dir: process.env.CLAUDE_CONFIG_DIR ?? null, proxy: process.env.HTTPS_PROXY ?? null }));
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    const ok = (response) => process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } }) + '\\n');
    if (m.request.subtype === 'initialize') ok({ models: [{ value: 'default', displayName: 'Default (recommended)', description: 'Opus 5.5 · most capable', resolvedModel: 'claude-opus-5-5' }, { value: 'sonnet', displayName: 'Sonnet' }, { value: 'default' }], account: { subscriptionType: 'max' } });
    if (m.request.subtype === 'get_usage') ok({ subscription_type: 'max', rate_limits_available: true, rate_limits: { five_hour: { utilization: 37, resets_at: '2026-12-10T18:00:00Z' }, seven_day: { utilization: 12.34, resets_at: 1797000000 }, model_scoped: [{ display_name: 'Opus', utilization: 5, resets_at: null }] } });
  }
});
process.stdin.on('end', () => process.exit(0));
`,
      { mode: 0o755 },
    );
    const p = findProviders(ctxOf(home, { PATH: `${bin}:${process.env.PATH ?? ''}`, HTTPS_PROXY: 'http://proxy.invalid:3128' })).find((x) => x.report.id === 'claude-code:~/.claude')!;
    const r = await askProvider(p);
    expect(r.models).toMatchObject({ state: 'ok', via: "Claude Code's /model menu", ids: [{ id: 'default', name: 'Default (recommended)', description: 'Opus 5.5 · most capable', resolved: 'claude-opus-5-5' }, { id: 'sonnet', name: 'Sonnet' }] });
    expect(r.models.ids).toHaveLength(2);
    expect(r.account).toMatchObject({ state: 'ok', plan: 'max' });
    expect(r.account?.usage).toEqual([
      { id: 'five_hour', usedPercent: 37, windowMins: 300, resetsAt: Date.parse('2026-12-10T18:00:00Z') },
      { id: 'seven_day', usedPercent: 12.3, windowMins: 10080, resetsAt: 1797000000000 },
      { id: 'seven_day:Opus', usedPercent: 5, windowMins: 10080 },
    ]);
    // Its own home: started without CLAUDE_CONFIG_DIR (Claude Code's keychain item for it has no suffix), with the machine's proxy.
    const got = JSON.parse(readFileSync(seen, 'utf8')) as { args: string[]; dir: string | null; proxy: string | null };
    expect(got.dir).toBeNull();
    expect(got.proxy).toBe('http://proxy.invalid:3128');
    expect(got.args).toEqual(expect.arrayContaining(['--input-format', 'stream-json', '--no-session-persistence', '--strict-mcp-config']));
  });

  it('reads an API key or signed-out home as no subscription usage', () => {
    expect(claudeUsageOf({ rate_limits_available: false })).toEqual({ available: false, usage: [] });
    expect(claudeUsageOf({ subscription_type: 'Claude Team', rate_limits_available: true, rate_limits: { limits: [{ kind: 'session', percent: 80, resets_at: 1797000000 }] } })).toEqual({ available: true, plan: 'team', usage: [{ id: 'five_hour', usedPercent: 80, windowMins: 300, resetsAt: 1797000000000 }] });
    expect(claudeUsageOf({ nothing: 1 })).toBeUndefined();
  });

  it('says why when the gateway refuses', async () => {
    const home = fakeHome();
    const px = await proxy(() => ({ error: { message: 'bad key' } }));
    const p = findProviders(ctxOf(home, { HTTP_PROXY: px.url, NO_PROXY: 'localhost', GATEWAY_KEY: SECRET })).find((x) => x.report.id === 'codex:~/.codex#gateway')!;
    // The proxy answers 200 with an error body of no list: another shape.
    const r = await askProvider(p);
    expect(r.models.state).toBe('failed');
    expect(r.models.message).not.toContain(SECRET);
  });
});

describe('starting a session with a provider', () => {
  const claude = { name: 'claude', kind: 'claude-code', env: {}, profiles: {}, options: {}, run: {}, launch: { claudePath: '/bin/true' } } as unknown as Instance;
  const codex = { name: 'codex', kind: 'codex', env: {}, profiles: {}, options: {}, run: {}, launch: { bin: '/bin/true' } } as unknown as Instance;
  const run = (o: Partial<RunSpec> = {}) => ({ harness: 'x', model: '', profile: 'restricted', ...o }) as RunSpec;

  it('gives the terminal UI exactly that home and settings file', () => {
    const home = fakeHome();
    const ctx = ctxOf(home);
    const plan = withProvider({ instance: claude, args: { cwd: '/', run: run({ provider: 'claude-code:~/.config/claude/setting.json' }) } }, providerLaunch('claude-code:~/.config/claude/setting.json', ctx), true);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const cmd = claudePaneCommand(plan.value.instance, { uuid: '00000000-0000-4000-8000-000000000000', run: plan.value.args.run }, { PATH: '/bin', CLAUDE_CONFIG_DIR: '/somewhere/else' });
    expect(cmd.env.CLAUDE_CONFIG_DIR).toBe(join(home, '.config', 'claude'));
    expect(cmd.argv.slice(cmd.argv.indexOf('--settings'), cmd.argv.indexOf('--settings') + 2)).toEqual(['--settings', join(home, '.config', 'claude', 'setting.json')]);
    // The harness's own home: started without the variable, as a person starts it (its sign-in is kept under that).
    const own = withProvider({ instance: claude, args: { cwd: '/', run: run({ provider: 'claude-code:~/.claude' }) } }, providerLaunch('claude-code:~/.claude', ctx), true);
    if (!own.ok) throw new Error('refused');
    const c2 = claudePaneCommand(own.value.instance, { uuid: '00000000-0000-4000-8000-000000000000', run: own.value.args.run }, { PATH: '/bin', CLAUDE_CONFIG_DIR: '/somewhere/else' });
    expect(c2.env.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(c2.argv).not.toContain('--settings');
  });

  it("gives Codex its model provider or profile, and refuses another kind's provider or an unknown one", () => {
    const home = fakeHome();
    const ctx = ctxOf(home);
    const plan = withProvider({ instance: codex, args: { cwd: '/', run: run({ provider: 'codex:~/.codex#gateway' }) } }, providerLaunch('codex:~/.codex#gateway', ctx), true);
    if (!plan.ok) throw new Error('refused');
    const cmd = codexPaneCommand(plan.value.instance, { run: plan.value.args.run }, { PATH: '/bin' });
    expect(cmd.argv.join(' ')).toContain('model_provider="gateway"');
    const prof = withProvider({ instance: codex, args: { cwd: '/', run: run({ provider: 'codex:~/.codex#profile:fast' }) } }, providerLaunch('codex:~/.codex#profile:fast', ctx), true);
    if (!prof.ok) throw new Error('refused');
    expect(codexPaneCommand(prof.value.instance, { run: prof.value.args.run }, { PATH: '/bin' }).argv.join(' ')).toContain('profile="fast"');
    const other = withProvider({ instance: codex, args: { cwd: '/', run: run({ provider: 'claude-code:~/.claude' }) } }, providerLaunch('claude-code:~/.claude', ctx), true);
    expect(other.ok ? undefined : other.error.code).toBe('provider_other_harness');
    const none = withProvider({ instance: codex, args: { cwd: '/', run: run({ provider: 'codex:~/nowhere' }) } }, providerLaunch('codex:~/nowhere', ctx), true);
    expect(none.ok ? undefined : none.error.code).toBe('provider_unknown');
  });

  it('headless: the home as a variable and the file\'s keys under the session\'s own', () => {
    const home = fakeHome();
    const plan = withProvider({ instance: claude, args: { cwd: '/', run: run({ provider: 'claude-code:~/.config/claude/setting.json', settings: { model: 'mine' } }) } }, providerLaunch('claude-code:~/.config/claude/setting.json', ctxOf(home)), false);
    if (!plan.ok) throw new Error('refused');
    expect(plan.value.args.run.env).toMatchObject({ CLAUDE_CONFIG_DIR: join(home, '.config', 'claude') });
    expect(plan.value.args.run.settings).toMatchObject({ model: 'mine', env: { ANTHROPIC_BASE_URL: 'http://gateway.invalid' } });
  });
});

describe('helpers', () => {
  it('redacts every credential and a URL with a password', () => {
    const r = redactConfig({ env: { ANTHROPIC_AUTH_TOKEN: SECRET, ANTHROPIC_BASE_URL: 'https://u:p4ss@gw.example' }, apiKeyHelper: 'echo hi', http_headers: { 'X-Team': 'abc' }, model: 'x' }) as Record<string, Record<string, string>>;
    expect(r.env!.ANTHROPIC_AUTH_TOKEN).toBe('set');
    expect(r.env!.ANTHROPIC_BASE_URL).toBe('set');
    expect(r.http_headers!['X-Team']).toBe('set');
    expect(r.model).toBe('x');
  });

  it('names the keys a file sets as the schema names them', () => {
    const schema = claudeCodeHarnessModule.settings!;
    const doc = { env: { ANTHROPIC_BASE_URL: 'u' }, permissions: { defaultMode: 'plan', allow: ['Bash'] }, hooks: { Stop: [] }, model: 'm' };
    expect(keysOf(doc, schema)).toEqual(expect.arrayContaining(['env:ANTHROPIC_BASE_URL', 'settings:permissions.defaultMode', 'settings:permissions.allow', 'settings:model']));
    expect(keysOf(doc, schema).some((k) => k.startsWith('settings:hooks'))).toBe(true);
    expect(valuesOf(doc, schema).settings?.['permissions.defaultMode']).toBe('plan');
  });

  it('groups a setting by its key and weighs the owner\'s use', () => {
    expect(settingCategory({ key: 'ANTHROPIC_BASE_URL', in: 'env' })).toBe('model');
    expect(settingCategory({ key: 'HTTPS_PROXY', in: 'env' })).toBe('network');
    expect(settingCategory({ key: 'permissions.allow', in: 'settings' }, new Map([['permissions', 8]]))).toBe('permissions');
    expect(useScore({ machines: 3, homes: 4, defaults: 0, sessions: 0 })).toBeGreaterThan(useScore({ machines: 0, homes: 0, defaults: 0, sessions: 2 }));
  });

  it('reads a Codex config.toml', () => {
    const t = parseToml('a = "x" # c\n[t."q.k"]\nb = [1, 2,\n 3]\nc = { d = true }\ns = \'\'\'raw\nline\'\'\'\n[[arr]]\nn = 1\n[[arr]]\nn = 2\n');
    expect(t).toEqual({ a: 'x', t: { 'q.k': { b: [1, 2, 3], c: { d: true }, s: 'raw\nline' } }, arr: [{ n: 1 }, { n: 2 }] });
  });
});
