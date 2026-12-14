import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { providerModelOf, sessionProviderWindow, windowMarkerTooBig, type MachineProvider, type RunSpec } from '@agents-io/protocol';
import { claudeCodeHarnessModule } from '@agents-io/harness-claude-code';
import type { Instance } from '../src/config.js';
import { claudeCodeKnowsModel, claudeWindowFor, withClaudeWindow } from '../src/model-window.js';
import { claudePaneCommand } from '../src/pane/command.js';
import { modelsFromBody, ProviderService } from '../src/providers.js';

/*
 * A gateway model's window comes from its provider, when the provider declares it (owner, 2026-12-12).
 * The listing keeps what the endpoint says of each model; a window counts only when the endpoint says it
 * is the model's own (the official endpoint, or `token_limits_source: documented | operator`): a
 * gateway's compatibility default (AsterGate's 200k for a model it has no entry for) is kept as said and
 * decides nothing. A Claude Code launch on a model it does not know gets a declared window as
 * `CLAUDE_CODE_MAX_CONTEXT_TOKENS`, never over one set already.
 */

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const s of servers.splice(0)) s.close();
});

/**
 * A recorded `GET /v1/models` answer of an Anthropic-protocol gateway as it answers today (synthetic names): every
 * entry carries `max_input_tokens`, the same 200k for a model the gateway has no entry for as for one it knows, and
 * nothing says which is which.
 */
const RECORDED = {
  data: [
    { type: 'model', id: 'anthropic-compat/gw-model-large', display_name: 'gw-model-large', created_at: '1970-01-01T00:00:00Z', max_input_tokens: 200000, max_tokens: 64000 },
    { type: 'model', id: 'gw-model-small', display_name: 'gw-model-small', max_input_tokens: 200000, max_tokens: 64000 },
    { type: 'model', id: 'claude-opus-5-5', display_name: 'claude-opus-5-5', max_input_tokens: 1000000, max_tokens: 128000 },
  ],
  has_more: false,
  first_id: 'anthropic-compat/gw-model-large',
  last_id: 'claude-opus-5-5',
};

/** The same gateway once it says where each limit comes from (`token_limits_source`). */
const DECLARED = {
  data: [
    { type: 'model', id: 'anthropic-compat/gw-model-large', display_name: 'GW Large', max_input_tokens: 200000, max_tokens: 64000, token_limits_source: 'operator' },
    { type: 'model', id: 'gw-model-small', display_name: 'GW Small', max_input_tokens: 128000, max_tokens: 8192, token_limits_source: 'documented' },
    { type: 'model', id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', max_input_tokens: 1000000, max_tokens: 128000, token_limits_source: 'documented' },
    { type: 'model', id: 'gw-model-unsaid', display_name: 'GW Unsaid', max_input_tokens: 200000, max_tokens: 64000, token_limits_source: 'default' },
  ],
  has_more: false,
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
async function service(home: string, inst: Instance, answer: unknown = DECLARED): Promise<ProviderService> {
  const px = await proxy(answer);
  const svc = new ProviderService(() => ({
    home,
    env: { HOME: home, PATH: process.env.PATH ?? '', HTTP_PROXY: px, NO_PROXY: '', CLAUDE_CONFIG_DIR: join(home, '.config', 'claude') },
    instances: [{ name: inst.name, kind: 'claude-code', launch: { configDir: join(home, '.config', 'claude') }, env: {} }],
    schemas: { 'claude-code': claudeCodeHarnessModule.settings },
  }));
  await svc.list({ refresh: true });
  return svc;
}

describe('a provider keeps each model limits, and a window only where it is declared', () => {
  it("uses AsterGate's input-specific source for the bare Neon ID at launch and in the meter", async () => {
    const home = gatewayHome('gemini-4-neon');
    const svc = await service(home, instance(), { data: [
      { id: 'anthropic-compat/gemini-4-neon', max_input_tokens: 1048576, max_input_tokens_source: 'operator' },
      { id: 'small', max_input_tokens: 128000, max_input_tokens_source: 'documented' },
      { id: 'compat', max_input_tokens: 200000, max_input_tokens_source: 'default', token_limits_source: 'documented' },
    ] });
    const provider = svc.forLaunch('claude-code', 'claude', undefined)!;
    expect(provider.models?.ids?.map(m => m.contextWindow)).toEqual([1048576, 128000, undefined]);
    expect(withClaudeWindow({ kind: 'claude-code', provider, run: run() }).env).toEqual({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1048576' });
    expect(sessionProviderWindow([{ ...provider.found.report, models: provider.models }], { kind: 'claude-code', model: 'gemini-4-neon', instance: 'claude' })).toBe(1048576);
  });
  it("keeps a gateway's limits as said; a default is no window", () => {
    expect(modelsFromBody(JSON.stringify(RECORDED))).toEqual([
      { id: 'anthropic-compat/gw-model-large', name: 'gw-model-large', maxInputTokens: 200000, maxOutputTokens: 64000 },
      { id: 'gw-model-small', maxInputTokens: 200000, maxOutputTokens: 64000 },
      { id: 'claude-opus-5-5', maxInputTokens: 1000000, maxOutputTokens: 128000 },
    ]);
    expect(modelsFromBody(JSON.stringify(DECLARED))).toEqual([
      { id: 'anthropic-compat/gw-model-large', name: 'GW Large', maxInputTokens: 200000, maxOutputTokens: 64000, contextWindow: 200000 },
      { id: 'gw-model-small', name: 'GW Small', maxInputTokens: 128000, maxOutputTokens: 8192, contextWindow: 128000 },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', maxInputTokens: 1000000, maxOutputTokens: 128000, contextWindow: 1000000 },
      { id: 'gw-model-unsaid', name: 'GW Unsaid', maxInputTokens: 200000, maxOutputTokens: 64000 },
    ]);
    // The official endpoint's limits are the models' own.
    expect(modelsFromBody(JSON.stringify(RECORDED), true)?.[2]).toEqual({ id: 'claude-opus-5-5', maxInputTokens: 1000000, maxOutputTokens: 128000, contextWindow: 1000000 });
    const others = { data: [{ id: 'or/model', context_length: 262144, top_provider: { max_completion_tokens: 32768 } }, { id: 'vllm-model', max_model_len: '32768' }, { id: 'bad', max_input_tokens: -1, context_window: 0 }] };
    expect(modelsFromBody(JSON.stringify(others))).toEqual([{ id: 'or/model', maxInputTokens: 262144, maxOutputTokens: 32768 }, { id: 'vllm-model', maxInputTokens: 32768 }, { id: 'bad' }]);
  });

  it("a [1m] marker is never wrong against a gateway's default; it is against a declared window", async () => {
    const home = gatewayHome('gw-model-large[1m]');
    const today = (await (await service(home, instance(), RECORDED)).list()).providers.find((x) => x.id === 'claude-code:~/.config/claude')!;
    expect(today.models?.ids?.[0]).toMatchObject({ maxInputTokens: 200000 });
    expect(today.models?.ids?.[0]?.contextWindow).toBeUndefined();
    expect(windowMarkerTooBig(today.models, today.model)).toBeUndefined();
    const declared = (await (await service(home, instance())).list()).providers.find((x) => x.id === 'claude-code:~/.config/claude')!;
    expect(windowMarkerTooBig(declared.models, declared.model)).toEqual({ marker: 1_000_000, window: 200000, fixed: 'gw-model-large' });
    expect(windowMarkerTooBig(declared.models, 'gw-model-large[200k]')).toBeUndefined();
    expect(windowMarkerTooBig(declared.models, 'gw-model-unsaid[1m]')).toBeUndefined();
  });

  it('matches a model id with or without its marker and the gateway namespace', () => {
    const models = modelsFromBody(JSON.stringify(DECLARED))!;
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
    const models = { state: 'ok', ids: modelsFromBody(JSON.stringify(DECLARED))! };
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
  it("gets nothing from a gateway's default: Claude Code keeps its own window and the [1m] the person chose", async () => {
    const home = gatewayHome('gw-model-large[1m]');
    const provider = (await service(home, instance(), RECORDED)).forLaunch('claude-code', 'claude', undefined)!;
    expect(provider.models?.ids?.length).toBe(3);
    expect(claudeWindowFor({ kind: 'claude-code', run: run(), provider })).toBeUndefined();
    expect(claudeWindowFor({ kind: 'claude-code', run: run({ model: 'gw-model-small' }), provider })).toBeUndefined();
  });

  it("gets the window its provider declares, in the terminal UI's environment too", async () => {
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
