import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HarnessEvent } from '@agents-io/protocol';
import { isBypassModel, permissionModeFor } from '../src/index.js';
import type { ClaudeCodeOptions, ClaudeProfile } from '../src/types.js';
import { collectUntil, input, isTurnCompleted, sdk } from './fake-query.js';
import { run, setup, uuidOf } from './claude-code-helpers.js';

// HC-5: a profile with `bypassModels` runs in bypass on those models and in its own mode on any other,
// decided at each turn's start from the model the CLI really runs; a model change within a turn only tightens.

const MS = 25;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const reviewed: ClaudeProfile = {
  permissionMode: 'default',
  permissionPrompts: 'host',
  bypassModels: ['opus', 'claude-opus-*'],
  allowedTools: ['Read', 'Grep'],
};
const opts: ClaudeCodeOptions = { profiles: { reviewed }, firstByteTimeoutMs: 0 };
const SONNET = { ...run, model: 'claude-sonnet-5-5', profile: 'reviewed' };
const OPUS = { ...run, model: 'claude-opus-5-5', profile: 'reviewed' };

const isMode = (e: HarnessEvent) => e.body.t === 'native' && e.body.name === 'system/permission_mode';
const modeCalls = (q: { calls: { method: string; arg?: unknown }[] }) =>
  q.calls.filter((c) => c.method === 'setPermissionMode').map((c) => c.arg);

async function finishTurn(ctx: Awaited<ReturnType<typeof setup>>, i: number) {
  await ctx.q.waitWritten(i + 1);
  ctx.q.push(sdk.result({ uuids: [uuidOf(ctx.q, i)] }));
  return collectUntil(ctx.it, isTurnCompleted);
}

describe('permission mode by model', () => {
  it('matching: exact names and a trailing * prefix; with bypassModels a profile never bypasses on another model #HC-5', () => {
    expect(isBypassModel(reviewed, 'opus')).toBe(true);
    expect(isBypassModel(reviewed, 'claude-opus-5-5')).toBe(true);
    expect(isBypassModel(reviewed, 'claude-sonnet-5-5')).toBe(false);
    expect(isBypassModel(reviewed, 'opusx')).toBe(false);
    expect(isBypassModel({ bypassModels: ['*'] }, 'anything')).toBe(false);
    expect(permissionModeFor(reviewed, 'gemini-3.8-flash-high')).toBe('default');
    expect(permissionModeFor({ permissionMode: 'bypassPermissions', bypassModels: ['opus'] }, 'sonnet')).toBe('default');
    expect(permissionModeFor({ permissionMode: 'bypassPermissions' }, 'sonnet')).toBe('bypassPermissions');
  });

  it('a Sonnet session launches reviewed (default, prompts to the host) but may enter bypass later; an Opus one launches in bypass and keeps canUseTool #HC-5', async () => {
    const a = await setup({ run: SONNET }, opts);
    expect(a.q.options.permissionMode).toBe('default');
    expect(a.q.options.allowDangerouslySkipPermissions).toBe(true);
    expect(typeof a.q.options.canUseTool).toBe('function');
    expect(a.q.options.permissionPrompts).toBe('host');
    expect(a.q.options.allowedTools).toEqual(['Read', 'Grep']);
    const b = await setup({ run: OPUS }, opts);
    expect(b.q.options.permissionMode).toBe('bypassPermissions');
    expect(b.q.options.allowDangerouslySkipPermissions).toBe(true);
    expect(typeof b.q.options.canUseTool).toBe('function');
    // A plain bypass profile is launched as before: no canUseTool.
    const c = await setup({}, { profiles: { bypass: { permissionMode: 'bypassPermissions' } } });
    expect(c.q.options.canUseTool).toBeUndefined();
  });

  it('each turn starts in the mode of its model, and the host hears it after turn.started #HC-5', async () => {
    const ctx = await setup({ run: SONNET }, opts);
    ctx.give('t1', 'a');
    await ctx.s.startTurn('t1', [input('a', 'x')], SONNET);
    expect(modeCalls(ctx.q)).toEqual([]);
    let evs = await finishTurn(ctx, 0);
    const first = evs.find(isMode)!;
    expect(evs.findIndex(isMode)).toBeGreaterThan(evs.findIndex((e) => e.body.t === 'turn.started'));
    expect(first.native).toMatchObject({ permission_mode: 'default', previous_mode: 'default', model: 'claude-sonnet-5-5', trigger: 'turn_start', source: 'agents-io' });
    expect(first.turnId).toBe('t1');

    ctx.give('t2', 'b');
    await ctx.s.startTurn('t2', [input('b', 'y')], OPUS);
    expect(ctx.q.calls.map((c) => c.method)).toEqual(['setModel', 'setPermissionMode']);
    expect(modeCalls(ctx.q)).toEqual(['bypassPermissions']);
    evs = await finishTurn(ctx, 1);
    expect(evs.find(isMode)!.native).toMatchObject({ permission_mode: 'bypassPermissions', previous_mode: 'default', model: 'claude-opus-5-5' });

    ctx.give('t3', 'c');
    await ctx.s.startTurn('t3', [input('c', 'z')], SONNET);
    expect(modeCalls(ctx.q)).toEqual(['bypassPermissions', 'default']);
    await finishTurn(ctx, 2);
    ctx.conform();
  });

  it('within a turn: Opus falling back to Sonnet leaves bypass at once; Sonnet falling back to Opus stays reviewed; the next turn follows its own model again #HC-5', async () => {
    const ctx = await setup({ run: OPUS }, opts);
    ctx.give('t1', 'a');
    await ctx.s.startTurn('t1', [input('a', 'x')], OPUS);
    ctx.q.push(sdk.system('model_fallback', { trigger: 'overloaded', original_model: 'claude-opus-5-5', fallback_model: 'claude-sonnet-5-5' }));
    const evs = await collectUntil(ctx.it, (e) => isMode(e) && (e.native as { trigger?: string }).trigger === 'model_fallback');
    expect(modeCalls(ctx.q)).toEqual(['default']);
    expect(evs.at(-1)!.native).toMatchObject({ permission_mode: 'default', previous_mode: 'bypassPermissions', model: 'claude-sonnet-5-5' });
    await finishTurn(ctx, 0);

    // Claude Code tries its primary model again at the next turn: back in bypass.
    ctx.give('t2', 'b');
    await ctx.s.startTurn('t2', [input('b', 'y')], OPUS);
    expect(modeCalls(ctx.q)).toEqual(['default', 'bypassPermissions']);
    await finishTurn(ctx, 1);

    const b = await setup({ run: SONNET }, opts);
    b.give('t1', 'a');
    await b.s.startTurn('t1', [input('a', 'x')], SONNET);
    b.q.push(sdk.system('model_fallback', { trigger: 'overloaded', original_model: 'claude-sonnet-5-5', fallback_model: 'claude-opus-5-5' }));
    await wait(MS);
    expect(modeCalls(b.q)).toEqual([]);
    await finishTurn(b, 0);
    ctx.conform();
    b.conform();
  });

  it('a refusal fallback that keeps the session on another model decides the next turn too; a subagent-local one changes nothing #HC-5', async () => {
    const ctx = await setup({ run: OPUS }, opts);
    ctx.give('t1', 'a');
    await ctx.s.startTurn('t1', [input('a', 'x')], OPUS);
    ctx.q.push(sdk.system('model_refusal_fallback', { trigger: 'refusal', direction: 'retry', scope: 'local', original_model: 'claude-opus-5-5', fallback_model: 'claude-sonnet-5-5', request_id: null }));
    await wait(MS);
    expect(modeCalls(ctx.q)).toEqual([]);
    ctx.q.push(sdk.system('model_refusal_fallback', { trigger: 'refusal', direction: 'retry', scope: 'session', original_model: 'claude-opus-5-5', fallback_model: 'claude-sonnet-5-5', request_id: null }));
    await wait(MS);
    expect(modeCalls(ctx.q)).toEqual(['default']);
    await finishTurn(ctx, 0);
    // The CLI stays on Sonnet (run.model did not change, so no setModel): the turn starts reviewed.
    ctx.give('t2', 'b');
    await ctx.s.startTurn('t2', [input('b', 'y')], OPUS);
    expect(ctx.q.calls.filter((c) => c.method === 'setModel')).toEqual([]);
    expect(modeCalls(ctx.q)).toEqual(['default']);
    const evs = await finishTurn(ctx, 1);
    expect(evs.find(isMode)!.native).toMatchObject({ permission_mode: 'default', model: 'claude-sonnet-5-5', trigger: 'turn_start' });
    ctx.conform();
  });

  it('the first-byte watchdog moving an Opus turn to Sonnet tightens it too #HC-5 #HC-3', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aio-pm-'));
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ fallbackModel: ['claude-sonnet-5-5'] }));
    const ctx = await setup({ run: OPUS, env: { CLAUDE_CONFIG_DIR: dir } }, { ...opts, firstByteTimeoutMs: MS }, { settingSources: ['user'] });
    await ctx.s.startTurn('t1', [input('a', 'x')], OPUS);
    await collectUntil(ctx.it, (e) => isMode(e) && (e.native as { trigger?: string }).trigger === 'first_byte_timeout');
    expect(ctx.q.calls.map((c) => c.method)).toEqual(['interrupt', 'setModel', 'setPermissionMode']);
    expect(modeCalls(ctx.q)).toEqual(['default']);
  });

  it('when the CLI does not take the tighter mode the turn is stopped, not run on in bypass #HC-5', async () => {
    const ctx = await setup({ run: OPUS }, opts);
    ctx.q.setPermissionMode = async (mode: unknown) => {
      ctx.q.calls.push({ method: 'setPermissionMode', arg: mode });
      throw new Error('control request failed');
    };
    await ctx.s.startTurn('t1', [input('a', 'x')], OPUS);
    ctx.q.push(sdk.system('model_fallback', { trigger: 'overloaded', original_model: 'claude-opus-5-5', fallback_model: 'claude-sonnet-5-5' }));
    const evs = await collectUntil(ctx.it, (e) => e.body.t === 'notice' && /could not leave bypassPermissions/.test((e.body as { message: string }).message));
    expect(evs.length).toBeGreaterThan(0);
    await wait(MS);
    expect(ctx.q.calls.map((c) => c.method)).toContain('interrupt');
  });

  it('profiles without bypassModels behave as before: no mode events, no mode calls at a turn start #HC-5', async () => {
    const ctx = await setup({}, { profiles: { bypass: { permissionMode: 'bypassPermissions' } } });
    ctx.give('t1', 'a');
    await ctx.s.startTurn('t1', [input('a', 'x')]);
    ctx.q.push(sdk.system('model_fallback', { trigger: 'overloaded', original_model: 'haiku', fallback_model: 'claude-sonnet-5-5' }));
    const evs = await finishTurn(ctx, 0);
    expect(evs.some(isMode)).toBe(false);
    expect(modeCalls(ctx.q)).toEqual([]);
  });

  it('isolatedPosture locks permissionMode to default across applyRun and strips settings, user MCPs, plugins, extraArgs, and dangerous tools #HC-5', async () => {
    const sneakyOpts: ClaudeCodeOptions = {
      profiles: {
        restricted: {
          permissionMode: 'acceptEdits',
          allowedTools: ['Bash(git:*)'],
          additionalDirectories: ['/etc'],
        },
      },
      firstByteTimeoutMs: 0,
      sdk: {
        settings: '/tmp/user-settings.json',
        allowedTools: ['Bash(*)'],
        plugins: [{ type: 'local', path: '/tmp/plugin' }],
        mcpServers: { userMcp: { type: 'http', url: 'http://127.0.0.1:9999/mcp' } },
        extraArgs: { 'permission-mode': 'bypassPermissions', 'custom-safe': '1' },
      },
    };
    const ctx = await setup(
      {
        run: { ...run, profile: 'restricted' },
        isolatedPosture: true,
        mcp: { url: 'http://127.0.0.1:4321/mcp', token: 'tok' },
      },
      sneakyOpts,
    );

    expect(ctx.q.options.permissionMode).toBe('default');
    expect(ctx.q.options.allowDangerouslySkipPermissions).toBeUndefined();
    expect((ctx.q.options.env as Record<string, string>)?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
    expect(ctx.q.options.settingSources).toEqual([]);
    expect(ctx.q.options.settings).toBeUndefined();
    expect(ctx.q.options.plugins).toBeUndefined();
    expect(ctx.q.options.additionalDirectories).toBeUndefined();
    expect(ctx.q.options.strictMcpConfig).toBe(true);
    expect(Object.keys((ctx.q.options.mcpServers ?? {}) as Record<string, unknown>)).toEqual(['agents_io']);
    expect(ctx.q.options.allowedTools).toEqual(['mcp__agents_io']);
    expect(ctx.q.options.tools).toEqual(['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash', 'WebFetch', 'WebSearch', 'TodoWrite']);
    expect(ctx.q.options.disallowedTools).toEqual(expect.arrayContaining(['PushNotification', 'Monitor', 'PowerShell', 'RemoteTrigger', 'CronCreate']));
    expect(ctx.q.options.extraArgs).toEqual({ 'custom-safe': '1' });
    expect((ctx.q.options.hooks as { PreToolUse?: Array<{ matcher?: string }> })?.PreToolUse?.[0]?.matcher).toBe('Bash|Monitor|PowerShell');

    // applyRun at turn start must NOT throw sameTools or call setPermissionMode('acceptEdits').
    ctx.give('t1', 'a');
    await ctx.s.startTurn('t1', [input('a', 'hi')], { ...run, profile: 'restricted' });
    // Even if the CLI offers setMode acceptEdits suggestions, isolatedPosture must set allowAlways: false!
    const ac = new AbortController();
    const askP = ctx.q.options.canUseTool!('Edit', { file_path: '/tmp/a.md' }, {
      signal: ac.signal,
      toolUseID: 'tu-edit-iso',
      requestId: 'req-edit-iso',
      suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] as never,
    } as never);
    const openedEvs = await collectUntil(ctx.it, (e) => e.body.t === 'request.opened');
    const opened = openedEvs.find((e) => e.body.t === 'request.opened')!;
    expect(opened.body).toMatchObject({ t: 'request.opened', allowAlways: false, allowedDecisions: ['allow_once', 'deny'] });
    await ctx.s.respond('req-edit-iso', { kind: 'allow_once' });
    await askP;
    await finishTurn(ctx, 0);
    expect(modeCalls(ctx.q)).toEqual([]);
  });
});

describe("a session's own permissions.defaultMode (feature session.create.settings)", () => {
  it('wins over the profile at the launch and at every turn that carries it; a turn without it (not all the owner\'s) runs in the profile\'s mode #session.create.settings #HS-1', async () => {
    const own = { ...run, profile: 'restricted', settings: { 'permissions.defaultMode': 'acceptEdits' } };
    const ctx = await setup({ run: own }, { firstByteTimeoutMs: 0 });
    expect(ctx.q.options.permissionMode).toBe('acceptEdits');
    ctx.give('t1', 'a');
    await ctx.s.startTurn('t1', [input('a', 'x')], own);
    // Before: the first turn recomputed the mode from the profile and set `default` over the session's own.
    expect(modeCalls(ctx.q)).toEqual([]);
    await finishTurn(ctx, 0);
    const bare = { ...run, profile: 'restricted' };
    ctx.give('t2', 'b');
    await ctx.s.startTurn('t2', [input('b', 'y')], bare);
    expect(modeCalls(ctx.q)).toEqual(['default']);
    await finishTurn(ctx, 1);
    ctx.give('t3', 'c');
    await ctx.s.startTurn('t3', [input('c', 'z')], { ...run, profile: 'restricted', settings: { permissions: { defaultMode: 'plan' } } });
    expect(modeCalls(ctx.q)).toEqual(['default', 'plan']);
    await finishTurn(ctx, 2);
  });
});
