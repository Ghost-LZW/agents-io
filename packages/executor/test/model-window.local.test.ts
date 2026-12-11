import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeCodeKnowsModel, providerModelOf, sessionProviderWindow, windowMarkerTooBig, type MachineProvider, type RunSpec } from '@agents-io/protocol';
import { claudeCodeHarnessModule } from '@agents-io/harness-claude-code';
import type { Instance } from '../src/config.js';
import { claudeWindowFor, withClaudeWindow } from '../src/model-window.js';
import { claudePaneCommand } from '../src/pane/command.js';
import { modelsFromBody, ProviderService } from '../src/providers.js';

/*
 * A gateway model's window comes from its provider (owner, 2026-12-12: a gateway model's session never
 * compacted: its id carried `[1m]`, the gateway takes 200k). The provider's listing keeps each model's
 * window and answer size; a Claude Code launch on a model it does not know gets that window as
 * `CLAUDE_CODE_MAX_CONTEXT_TOKENS`, never over one set already.
 */

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const s of servers.splice(0)) s.close();
});

/** A recorded `GET /v1/models` answer of an Anthropic-protocol gateway (synthetic names and numbers). */
const RECORDED = {
  data: [
    { type: 'model', id: 'anthropic-compat/gw-model-large', display_name: 'GW Large', created_at: '2026-11-01T00:00:00Z', max_input_tokens: 200000, max_tokens: 64000 },
    { type: 'model', id: 'gw-model-small', display_name: 'GW Small', max_input_tokens: 128000, max_tokens: 8192 },
    { type: 'model', id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', max_input_tokens: 1000000, max_tokens: 128000 },
    { type: 'model', id: 'gw-model-unsaid', display_name: 'GW Unsaid' },
  ],
  has_more: false,
  first_id: 'anthropic-compat/gw-model-large',
  last_id: 'gw-model-unsaid',
};

const SECRET = 'sk-gw-0123456789abcdefABCDEF0123456789';

function gatewayHome(model: string, env: Record<string, string> = {}): string {
  const home = mkdtempSync(join(tmpdir(), 'aio-win-'));
  dirs.push(home);
  mkdirSync(join(home, '.config', 'claude'), { recursive: true });
  writeFileSync(join(home, '.config', 'claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://gateway.invalid', ANTHROPIC_AUTH_TOKEN: SECRET, ...env }, model }));
  return home;
}

async function proxy(answer: unknown): Promise<string> {
  const s = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(answer));
  });
  s.on('connect', (_req, socket) => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    s.emit('connection', socket);
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as { port: number }).port}`;
}

const instance = (env: Record<string, string> = {}) => ({ name: 'claude', kind: 'claude-code', env, profiles: {}, options: {}, run: {}, launch: { claudePath: '/bin/true' } }) as unknown as Instance;
const run = (o: Partial<RunSpec> = {}) => ({ harness: 'claude', model: '', profile: 'restricted', ...o }) as RunSpec;

/** The service of a fake home whose gateway answers the recorded listing, asked once. */
async function service(home: string, inst: Instance): Promise<ProviderService> {
  const px = await proxy(RECORDED);
  const svc = new ProviderService(() => ({
    home,
    env: { HOME: home, PATH: process.env.PATH ?? '', HTTP_PROXY: px, NO_PROXY: '', CLAUDE_CONFIG_DIR: join(home, '.config', 'claude') },
    instances: [{ name: inst.name, kind: 'claude-code', launch: { configDir: join(home, '.config', 'claude') }, env: {} }],
    schemas: { 'claude-code': claudeCodeHarnessModule.settings },
  }));
  await svc.list({ refresh: true });
  return svc;
}

describe('a provider keeps each model window', () => {
  it('reads the window and answer size of a recorded /v1/models answer, and the shapes other gateways use', () => {
    expect(modelsFromBody(JSON.stringify(RECORDED))).toEqual([
      { id: 'anthropic-compat/gw-model-large', name: 'GW Large', contextWindow: 200000, maxOutputTokens: 64000 },
      { id: 'gw-model-small', name: 'GW Small', contextWindow: 128000, maxOutputTokens: 8192 },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', contextWindow: 1000000, maxOutputTokens: 128000 },
      { id: 'gw-model-unsaid', name: 'GW Unsaid' },
    ]);
    const others = { data: [{ id: 'or/model', context_length: 262144, top_provider: { max_completion_tokens: 32768 } }, { id: 'vllm-model', max_model_len: '32768' }, { id: 'bad', max_input_tokens: -1, context_window: 0 }] };
    expect(modelsFromBody(JSON.stringify(others))).toEqual([{ id: 'or/model', contextWindow: 262144, maxOutputTokens: 32768 }, { id: 'vllm-model', contextWindow: 32768 }, { id: 'bad' }]);
  });

  it('lists them with the provider, asked on the machine through its proxy', async () => {
    const home = gatewayHome('gw-model-large[1m]');
    const svc = await service(home, instance());
    const listed = await svc.list();
    const p = listed.providers.find((x) => x.id === 'claude-code:~/.config/claude')!;
    expect(p.models?.ids?.find((m) => m.id === 'anthropic-compat/gw-model-large')).toMatchObject({ contextWindow: 200000, maxOutputTokens: 64000 });
    // The file's model carries a marker bigger than the gateway takes: said, with the id without it.
    expect(windowMarkerTooBig(p.models, p.model)).toEqual({ marker: 1_000_000, window: 200000, fixed: 'gw-model-large' });
    expect(windowMarkerTooBig(p.models, 'gw-model-large[200k]')).toBeUndefined();
    expect(windowMarkerTooBig(p.models, 'gw-model-unsaid[1m]')).toBeUndefined();
  });

  it('matches a model id with or without its marker and the gateway namespace', () => {
    const models = modelsFromBody(JSON.stringify(RECORDED))!;
    expect(providerModelOf({ ids: models }, 'gw-model-large')?.contextWindow).toBe(200000);
    expect(providerModelOf({ ids: models }, 'anthropic-compat/gw-model-large[1m]')?.contextWindow).toBe(200000);
    expect(providerModelOf({ ids: models }, 'GW-MODEL-SMALL')?.contextWindow).toBe(128000);
    expect(providerModelOf({ ids: models }, 'not-listed')).toBeUndefined();
    expect(claudeCodeKnowsModel('claude-opus-5-5[1m]')).toBe(true);
    expect(claudeCodeKnowsModel('opus')).toBe(true);
    expect(claudeCodeKnowsModel('anthropic-compat/claude-opus-5-5')).toBe(false);
    expect(claudeCodeKnowsModel('gw-model-large')).toBe(false);
  });
});

describe("a session's context meter", () => {
  it("takes the window its provider lists: the run's provider, else its instance's, else the kind's default", () => {
    const models = { state: 'ok', ids: modelsFromBody(JSON.stringify(RECORDED))! };
    const mk = (id: string, o: Partial<MachineProvider> = {}): MachineProvider => ({ id, kind: 'claude-code', home: '~', via: ['home'], access: 'gateway', ...o });
    const providers = [
      mk('claude-code:~/.claude', { default: true, models: { state: 'ok', ids: [{ id: 'gw-model-large', contextWindow: 400000 }] } }),
      mk('claude-code:~/.config/claude', { usedBy: ['instance:claude-gw'], models }),
      mk('codex:~/.codex', { kind: 'codex', default: true, models }),
    ];
    expect(sessionProviderWindow(providers, { kind: 'claude-code', model: 'gw-model-large[1m]' })).toBe(400000);
    expect(sessionProviderWindow(providers, { kind: 'claude-code', model: 'gw-model-large[1m]', instance: 'claude-gw' })).toBe(200000);
    expect(sessionProviderWindow(providers, { kind: 'claude-code', model: 'gw-model-large', provider: 'claude-code:~/.config/claude' })).toBe(200000);
    expect(sessionProviderWindow(providers, { kind: 'claude-code', model: 'gw-model-unsaid' })).toBeUndefined();
    expect(sessionProviderWindow(undefined, { kind: 'claude-code', model: 'gw-model-large' })).toBeUndefined();
  });
});

describe('a Claude Code launch on a model it does not know', () => {
  it("gets the provider's window, in the terminal UI's environment too", async () => {
    const home = gatewayHome('gw-model-large[1m]');
    const inst = instance();
    const svc = await service(home, inst);
    const provider = svc.forLaunch('claude-code', 'claude', undefined)!;
    expect(provider.found.report.id).toBe('claude-code:~/.config/claude');
    // The model the file sets (no --model): the gateway's window.
    const r = withClaudeWindow({ kind: 'claude-code', run: run(), instanceEnv: inst.env, provider });
    expect(r.env).toEqual({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: '200000' });
    // The terminal UI takes the session's own variables in its private settings overlay's `env`.
    const files = mkdtempSync(join(tmpdir(), 'aio-win-files-'));
    dirs.push(files);
    const cmd = claudePaneCommand(inst, { uuid: '00000000-0000-4000-8000-000000000000', run: r, sessionFiles: { dir: files, session: 'b_1' } }, { PATH: '/bin' });
    const overlay = cmd.argv[cmd.argv.indexOf('--settings') + 1]!;
    expect(JSON.parse(readFileSync(overlay, 'utf8'))).toMatchObject({ env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '200000' } });
    // A model the session names, an alias the gateway maps.
    expect(claudeWindowFor({ kind: 'claude-code', run: run({ model: 'gw-model-small' }), provider })?.value).toBe('128000');
    expect(claudeWindowFor({ kind: 'claude-code', run: run({ model: 'sonnet', aliases: { sonnet: 'gw-model-small' } }), provider })?.value).toBe('128000');
    // Claude Code's own model, a model the gateway says no window of, an unmapped alias: nothing set.
    expect(claudeWindowFor({ kind: 'claude-code', run: run({ model: 'claude-opus-5-5' }), provider })).toBeUndefined();
    expect(claudeWindowFor({ kind: 'claude-code', run: run({ model: 'gw-model-unsaid' }), provider })).toBeUndefined();
    expect(claudeWindowFor({ kind: 'claude-code', run: run({ model: 'opus' }), provider })).toBeUndefined();
    expect(claudeWindowFor({ kind: 'codex', run: run({ model: 'gw-model-small' }), provider })).toBeUndefined();
  });

  it('never overrides a window set already: the session, its settings, the instance, the provider file', async () => {
    const home = gatewayHome('gw-model-large');
    const inst = instance();
    const svc = await service(home, inst);
    const provider = svc.forLaunch('claude-code', 'claude', undefined)!;
    const mine = withClaudeWindow({ kind: 'claude-code', run: run({ env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '150000' } }), provider });
    expect(mine.env).toEqual({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: '150000' });
    expect(claudeWindowFor({ kind: 'claude-code', run: run({ settings: { 'env.CLAUDE_CODE_MAX_CONTEXT_TOKENS': '150000' } }), provider })).toBeUndefined();
    expect(claudeWindowFor({ kind: 'claude-code', run: run({ settings: { env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '150000' } } }), provider })).toBeUndefined();
    expect(claudeWindowFor({ kind: 'claude-code', run: run(), instanceEnv: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '150000' }, provider })).toBeUndefined();
    const fileHome = gatewayHome('gw-model-large', { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '150000' });
    const fromFile = (await service(fileHome, inst)).forLaunch('claude-code', 'claude', undefined)!;
    expect(claudeWindowFor({ kind: 'claude-code', run: run(), provider: fromFile })).toBeUndefined();
  });
});
