import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContextUsage, SessionInfo, SessionInfoAnswer, SessionResolvedState, errors, parseModelContextWindow, type ContextUsage as ContextUsageType } from '@agents-io/protocol';
import { FEATURES, formatContextUsage, readGitBranchSync, resolveSessionState, resumeCommandFor } from '@agents-io/kernel';
import type { FakeTurnScript } from '@agents-io/testkit';
import { formatInfoLines } from '../src/cli.js';
import { cli } from './cli-helpers.js';
import { daemon, until } from './helpers.js';

describe('context fullness (feature session.context)', () => {
  it('advertises session.context, folds usage.context into SessionInfo and session.info, formats aio info and /status, and survives restart #SI-8', async () => {
    let nextContext: ContextUsageType | undefined = { used: 42300, limit: 200000, updatedAt: 1764830000000 };
    const script: FakeTurnScript = async (t) => {
      t.emit({ t: 'session.compacted', scope: 'context', status: 'completed', compactionId: `cmp:${t.turnId}` });
      // A summary follow-up with the same compactionId must not double-count compactions.
      t.emit({ t: 'session.compacted', scope: 'context', status: 'completed', compactionId: `cmp:${t.turnId}`, summary: 'short summary' });
      t.emit({ t: 'usage', usage: { input_tokens: 42300, output_tokens: 350 }, ...(nextContext ? { context: nextContext } : {}) }, { level: 'debug', audience: 'internal' });
      t.emit({ t: 'text.snapshot', text: 'done', final: true }, { audience: 'answer' });
    };
    const w = await daemon({ script });
    const c = await w.client();

    expect(FEATURES).toContain('session.context');
    expect(FEATURES).toContain('session.context.limit');
    expect(FEATURES).toContain('session.state');
    expect(await c.features()).toContain('session.context');
    expect(await c.features()).toContain('session.context.limit');
    expect(await c.features()).toContain('session.state');

    await c.input('s:ctx', 'first');
    await until(() => w.gw.sessions().find((x) => x.sessionKey === 's:ctx')?.state === 'idle');

    const s1 = w.gw.sessions().find((x) => x.sessionKey === 's:ctx')!;
    expect(errors(SessionInfo, s1)).toEqual([]);
    expect(s1.context).toEqual({ used: 42300, limit: 200000, limitSource: 'harness', updatedAt: 1764830000000 });
    expect(errors(ContextUsage, s1.context)).toEqual([]);
    expect(s1.resolvedState).toMatchObject({ phase: 'idle' });
    expect(errors(SessionResolvedState, s1.resolvedState)).toEqual([]);

    const info1 = await c.sessionInfo({ sessionKey: 's:ctx' });
    expect(errors(SessionInfoAnswer, info1)).toEqual([]);
    expect(info1.context).toEqual({ used: 42300, limit: 200000, limitSource: 'harness', updatedAt: 1764830000000 });
    expect(info1.counts).toMatchObject({ compactions: 1, outputTokens: 350 });
    expect(info1.resolvedState).toMatchObject({ phase: 'idle' });
    expect(formatInfoLines(info1)).toContain('context    42.3k / 200k (21%)');
    expect(formatContextUsage({ used: 42300, limit: 200000 })).toBe('42.3k / 200k (21%)');

    // CLI aio info --json matches frame answer; text output includes context line.
    const cliJson = JSON.parse((await cli(['info', 's:ctx', '--json', '--socket', w.config.socketPath])).out) as SessionInfoAnswer;
    expect(cliJson.context).toEqual(info1.context);
    const cliText = (await cli(['info', 's:ctx', '--socket', w.config.socketPath])).out;
    expect(cliText).toContain('context    42.3k / 200k (21%)');

    // A later turn with no `limit` (e.g. Claude observe or agy) updates `used` and never guesses `limit`.
    nextContext = { used: 18500, updatedAt: 1764830060000 };
    await c.input('s:ctx', 'second');
    await until(() => w.gw.sessions().find((x) => x.sessionKey === 's:ctx')?.context?.used === 18500);
    const s2 = w.gw.sessions().find((x) => x.sessionKey === 's:ctx')!;
    expect(s2.context).toEqual({ used: 18500, updatedAt: 1764830060000 });
    expect(s2.context).not.toHaveProperty('limit');
    expect(s2.context).not.toHaveProperty('limitSource');
    expect(formatContextUsage(s2.context!)).toBe('18.5k tokens');
    expect(formatContextUsage({ used: 42300, limit: 200000, limitSource: 'model' })).toBe('42.3k / 200k (21%, model)');
    expect(formatContextUsage({ used: 42300, limit: 200000, limitSource: 'config' })).toBe('42.3k / 200k (21%, config)');

    // Survives daemon restart on the same database.
    await w.stop();
    const again = await daemon({ script, dir: w.dir });
    const s3 = again.gw.sessions().find((x) => x.sessionKey === 's:ctx')!;
    expect(s3.context).toEqual({ used: 18500, updatedAt: 1764830060000 });
    await again.stop();
  });

  it('omits context when the harness emits no context usage #SI-8', async () => {
    const w = await daemon();
    const c = await w.client();
    await c.input('s:none', 'hi');
    await until(() => w.gw.sessions().find((x) => x.sessionKey === 's:none')?.state === 'idle');
    const s = w.gw.sessions().find((x) => x.sessionKey === 's:none')!;
    expect(s).not.toHaveProperty('context');
    const info = await c.sessionInfo({ sessionKey: 's:none' });
    expect(info).not.toHaveProperty('context');
    expect(formatInfoLines(info).some((l) => l.startsWith('context '))).toBe(false);
  });

  it('resolves authoritative session state, resumeCommand per harness, and local .git/HEAD branch #SI-8', () => {
    expect(resolveSessionState({ state: 'running', pendingRequests: 0, lastAt: 100 })).toEqual({ phase: 'running', reason: 'turn_active', confirmedAt: 100 });
    expect(resolveSessionState({ state: 'requires_action', pendingRequests: 0, lastAt: 100 })).toEqual({ phase: 'waiting', reason: 'pending_request', confirmedAt: 100 });
    expect(resolveSessionState({ state: 'stalled', pendingRequests: 0, lastAt: 100 })).toEqual({ phase: 'running', reason: 'turn_stalled', confirmedAt: 100 });
    expect(resolveSessionState({ state: 'running', pendingRequests: 1, lastAt: 100 })).toEqual({ phase: 'waiting', reason: 'pending_request', confirmedAt: 100 });
    expect(resolveSessionState({ state: 'ended', endedAt: 200, lastAt: 100, pendingRequests: 0 })).toEqual({ phase: 'ended', reason: 'process_exited', confirmedAt: 200 });
    expect(resolveSessionState({ state: 'idle', pendingRequests: 0, lastAt: 100, placement: { machine: 'box', self: false, state: 'away', hosting: 'terminal', observed: true } })).toEqual({
      phase: 'away',
      reason: 'machine_away',
      confirmedAt: 100,
    });
    expect(resolveSessionState({ state: 'idle', pendingRequests: 0, lastAt: 100, attention: { state: 'failed', reasons: [{ kind: 'failed', code: 'rate_limit', turnId: 't1', at: 100 }], since: 100, seq: 5 } })).toEqual({
      phase: 'failed',
      reason: 'rate_limit',
      confirmedAt: 100,
    });
    expect(resolveSessionState({ state: 'idle', pendingRequests: 0, lastAt: 100, placement: { machine: 'local', self: true, hosting: 'terminal', observed: true } })).toEqual({
      phase: 'unknown',
      reason: 'unconfirmed',
      confirmedAt: 100,
    });

    const resolveCmd = (k: string, id: string) =>
      k === 'claude-code' ? `claude --resume ${id}` : k === 'codex' ? `codex resume ${id}` : k === 'agy' ? `agy --resume ${id}` : undefined;
    expect(resumeCommandFor('claude-code', 'abc-123', resolveCmd)).toBe('claude --resume abc-123');
    expect(resumeCommandFor('codex', 'cx-123', resolveCmd)).toBe('codex resume cx-123');
    expect(resumeCommandFor('agy', 'ag-123', resolveCmd)).toBe('agy --resume ag-123');
    expect(resumeCommandFor('claude-code', 'bad; rm -rf /', resolveCmd)).toBeUndefined();
    expect(resumeCommandFor('claude-code', '--exec=bad', resolveCmd)).toBeUndefined();

    const dir = mkdtempSync(join(tmpdir(), 'aio-gitbranch-'));
    try {
      mkdirSync(join(dir, '.git'), { recursive: true });
      mkdirSync(join(dir, 'sub', 'nested'), { recursive: true });
      writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/feat/demo\n');
      expect(readGitBranchSync(join(dir, 'sub', 'nested'))).toBe('feat/demo');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves secondary context.limit with honest limitSource (harness > model > config > omitted) and never guesses from used #SI-8', async () => {
    // 1. Explicit model-id window marker parsing (syntax only, never a model-name lookup table)
    expect(parseModelContextWindow('synthetic-model[1m]')).toBe(1_000_000);
    expect(parseModelContextWindow('synthetic-model[200k]')).toBe(200_000);
    expect(parseModelContextWindow('synthetic-model[1.5M]')).toBe(1_500_000);
    expect(parseModelContextWindow('synthetic-model')).toBeUndefined();
    expect(parseModelContextWindow('synthetic-1m-model')).toBeUndefined();

    // 2. Model resolver catalog (`models.list` returning `contextWindow`) + operator `contextWindows` config + `harnesses.<name>.contextWindow`
    const dir = mkdtempSync(join(tmpdir(), 'aio-ctx-resolver-'));
    const listScript = join(dir, 'list.mjs');
    const resolveScript = join(dir, 'resolve.mjs');
    writeFileSync(
      listScript,
      `console.log(JSON.stringify([
        { name: 'cat-a', harness: 'claude-code', model: 'model-from-resolver', contextWindow: 512000, ready: true },
        { name: 'cat-other-kind', harness: 'codex', model: 'model-from-other-kind', contextWindow: 384000, ready: true },
        { name: 'cat-ambig-1', harness: 'claude-code', model: 'model-ambiguous', contextWindow: 200000, ready: true },
        { name: 'cat-ambig-2', harness: 'claude-code', model: 'model-ambiguous', contextWindow: 400000, ready: true },
        { name: 'cat-no-win', harness: 'claude-code', model: 'model-unknown-win', ready: true }
      ]));\n`,
    );
    writeFileSync(resolveScript, `console.log(JSON.stringify({ harness: 'claude-code', model: 'model-from-resolver', contextWindow: 512000 }));\n`);

    try {
      const w = await daemon({
        raw: {
          models: {
            list: [process.execPath, listScript],
            resolve: [process.execPath, resolveScript, '{name}'],
          },
          contextWindows: {
            'claude-code:model-kind-config': 300000,
            'codex:model-kind-config': 777000,
            'model-kind-config': 250000,
            'model-id-config': 128000,
            'model-from-resolver': 999999, // resolver ("model") must win over config!
          },
        },
      });
      const c = await w.client();

      const seed = (key: string, modelId: string | undefined, ctx: ContextUsageType, observed = false) => {
        w.gw.hub.append(key, {
          ts: 1_765_000_000_000,
          level: 'detail',
          audience: 'status',
          durability: 'durable',
          visibility: 'operators',
          harness: 'fake',
          generation: 1,
          body: { t: 'session.placed', machine: 'local', kind: 'fake', cwd: '/tmp/demo' },
        });
        if (observed) {
          w.gw.hub.append(key, {
            ts: 1_765_000_000_000,
            level: 'detail',
            audience: 'status',
            durability: 'durable',
            visibility: 'operators',
            harness: 'fake',
            generation: 1,
            body: { t: 'session.bound', nativeId: `m1/${key}`, observe: { origin: 'terminal', input: 'none', answers: 'none', interrupt: 'none' } },
          });
        }
        if (modelId !== undefined) {
          w.gw.hub.append(key, {
            ts: 1_765_000_000_001,
            level: 'detail',
            audience: 'status',
            durability: 'durable',
            visibility: 'operators',
            harness: 'fake',
            generation: 1,
            body: { t: 'session.ready', nativeId: `n_${key}`, ...(modelId ? { model: modelId } : {}) },
          });
        }
        w.gw.hub.append(key, {
          ts: 1_765_000_000_002,
          level: 'debug',
          audience: 'internal',
          durability: 'durable',
          visibility: 'operators',
          harness: 'fake',
          generation: 1,
          body: { t: 'usage', usage: { input_tokens: ctx.used }, context: ctx },
        });
      };

      // (a) Harness-reported limit wins over model marker, resolver, and config
      seed('s:win-harness', 'model-from-resolver[1m]', { used: 50000, limit: 272000, limitSource: 'harness', updatedAt: 100 });
      const infoHarness = await c.sessionInfo({ sessionKey: 's:win-harness' });
      expect(infoHarness.context).toEqual({ used: 50000, limit: 272000, limitSource: 'harness', updatedAt: 100 });

      // (b) Explicit `[1m]` model suffix gives `limitSource: "model"`
      seed('s:win-suffix', 'synthetic-x[1m]', { used: 237189, updatedAt: 200 });
      const infoSuffix = await c.sessionInfo({ sessionKey: 's:win-suffix' });
      expect(infoSuffix.context).toEqual({ used: 237189, limit: 1_000_000, limitSource: 'model', updatedAt: 200 });
      expect(formatInfoLines(infoSuffix)).toContain('context    237k / 1M (24%, model)');

      // (c) Model resolver catalog `contextWindow` gives `limitSource: "model"` and beats `contextWindows` config
      seed('s:win-resolver', 'model-from-resolver', { used: 102400, updatedAt: 300 });
      const infoResolver = await c.sessionInfo({ sessionKey: 's:win-resolver' });
      expect(infoResolver.context).toEqual({ used: 102400, limit: 512000, limitSource: 'model', updatedAt: 300 });
      expect(errors(ContextUsage, infoResolver.context)).toEqual([]);
      // Sync `sessions()` now also sees it from the cached catalog!
      expect(w.gw.sessions().find((s) => s.sessionKey === 's:win-resolver')?.context).toEqual({
        used: 102400,
        limit: 512000,
        limitSource: 'model',
        updatedAt: 300,
      });
      // `models` frame exposes `contextWindow` from the resolver catalog
      const modelsAns = await c.models({});
      expect(modelsAns.models.find((m) => m.name === 'cat-a')?.contextWindow).toBe(512000);

      // (d) Disagreement between two resolver catalog entries refuses to guess (omits limit & limitSource)
      seed('s:win-ambig', 'model-ambiguous', { used: 150000, updatedAt: 350 });
      const infoAmbig = await c.sessionInfo({ sessionKey: 's:win-ambig' });
      expect(infoAmbig.context).toEqual({ used: 150000, updatedAt: 350 });
      expect(infoAmbig.context).not.toHaveProperty('limit');
      expect(infoAmbig.context).not.toHaveProperty('limitSource');

      // (d2) Unambiguous cross-kind catalog fallback works when no same-kind entry matches
      seed('s:win-other-kind', 'model-from-other-kind', { used: 70000, updatedAt: 375 });
      const infoOtherKind = await c.sessionInfo({ sessionKey: 's:win-other-kind' });
      expect(infoOtherKind.context).toEqual({ used: 70000, limit: 384000, limitSource: 'model', updatedAt: 375 });

      // (e) Operator `contextWindows` config (`<kind>:<modelId>` preferred over `<modelId>`) gives `limitSource: "config"`
      seed('s:win-cfg-kind', 'model-kind-config', { used: 60000, updatedAt: 400 });
      const infoCfgKind = await c.sessionInfo({ sessionKey: 's:win-cfg-kind' });
      expect(infoCfgKind.context).toEqual({ used: 60000, limit: 300000, limitSource: 'config', updatedAt: 400 });

      seed('s:win-cfg-id', 'model-id-config', { used: 32000, updatedAt: 450 });
      const infoCfgId = await c.sessionInfo({ sessionKey: 's:win-cfg-id' });
      expect(infoCfgId.context).toEqual({ used: 32000, limit: 128000, limitSource: 'config', updatedAt: 450 });

      // (f) Unknown model with high `used` count omits both `limit` and `limitSource` (never guessed from `used`)
      seed('s:win-unknown', 'model-unknown-win', { used: 950000, updatedAt: 500 });
      const infoUnknown = await c.sessionInfo({ sessionKey: 's:win-unknown' });
      expect(infoUnknown.context).toEqual({ used: 950000, updatedAt: 500 });
      expect(infoUnknown.context).not.toHaveProperty('limit');
      expect(infoUnknown.context).not.toHaveProperty('limitSource');

      // (g) CLI `aio info --json` shows `limit` + `limitSource`
      const cliOut = JSON.parse((await cli(['info', 's:win-resolver', '--json', '--socket', w.config.socketPath])).out) as SessionInfoAnswer;
      expect(cliOut.context).toEqual({ used: 102400, limit: 512000, limitSource: 'model', updatedAt: 300 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // 3. `harnesses.<name>.contextWindow` applies to hosted sessions on that instance, NEVER to observed sessions
    const wInst = await daemon({
      raw: {
        harnesses: {
          'claude-custom': { use: 'claude-code', contextWindow: 180000 },
        },
        agents: {
          dev: { harness: 'claude-custom' },
        },
      },
    });
    const cInst = await wInst.client();
    wInst.gw.hub.append('s:hosted-inst', {
      ts: 1_765_000_000_000,
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      visibility: 'operators',
      harness: 'claude-custom',
      generation: 1,
      body: { t: 'session.placed', machine: 'local', kind: 'claude-code', instance: 'claude-custom', cwd: '/tmp/demo' },
    });
    wInst.gw.hub.append('s:hosted-inst', {
      ts: 1_765_000_000_001,
      level: 'debug',
      audience: 'internal',
      durability: 'durable',
      visibility: 'operators',
      harness: 'claude-custom',
      generation: 1,
      body: { t: 'usage', usage: { input_tokens: 45000 }, context: { used: 45000, updatedAt: 600 } },
    });
    const infoHosted = await cInst.sessionInfo({ sessionKey: 's:hosted-inst' });
    expect(infoHosted.context).toEqual({ used: 45000, limit: 180000, limitSource: 'config', updatedAt: 600 });
    // `models` frame exposes instance `contextWindow`
    const instModels = await cInst.models({});
    expect(instModels.models.find((m) => m.name === 'instance:claude-custom')?.contextWindow).toBe(180000);

    // Observed session must NOT inherit `harnesses.<name>.contextWindow`
    wInst.gw.hub.append('observe:m1/obs-1', {
      ts: 1_765_000_000_000,
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      visibility: 'operators',
      harness: 'observe',
      generation: 1,
      body: { t: 'session.bound', nativeId: 'm1/obs-1', observe: { origin: 'terminal', input: 'none', answers: 'none', interrupt: 'none' } },
    });
    wInst.gw.hub.append('observe:m1/obs-1', {
      ts: 1_765_000_000_001,
      level: 'debug',
      audience: 'internal',
      durability: 'durable',
      visibility: 'operators',
      harness: 'observe',
      generation: 1,
      body: { t: 'usage', usage: { input_tokens: 45000 }, context: { used: 45000, updatedAt: 601 } },
    });
    const infoObs = await cInst.sessionInfo({ sessionKey: 'observe:m1/obs-1' });
    expect(infoObs.context).toEqual({ used: 45000, updatedAt: 601 });
    expect(infoObs.context).not.toHaveProperty('limit');
    expect(infoObs.context).not.toHaveProperty('limitSource');
  });

  it('durably learns per-machine (kind, exact modelId) -> window from harness reports, replaces older with newer, enforces isolation and used <= window guard, and survives restart #SI-8', async () => {
    const w = await daemon({
      raw: {
        harnesses: {
          cc: { use: 'claude-code' },
          cx: { use: 'codex' },
        },
        agents: {
          dev: { harness: 'cc' },
        },
        defaultAgent: 'dev',
      },
    });
    const c = await w.client();

    const seed = (
      key: string,
      o: {
        machine: string;
        kind: string;
        modelId?: string;
        plannedModel?: string;
        version?: string;
        ctx?: ContextUsageType;
        observed?: boolean;
        ts?: number;
      },
    ) => {
      const ts = o.ts ?? 1_765_100_000_000;
      w.gw.hub.append(key, {
        ts,
        level: 'detail',
        audience: 'status',
        durability: 'durable',
        visibility: 'operators',
        harness: o.kind,
        generation: 1,
        body: { t: 'session.placed', machine: o.machine, kind: o.kind, cwd: '/tmp/demo' },
      });
      if (o.version) {
        w.gw.hub.append(key, {
          ts: ts + 1,
          level: 'detail',
          audience: 'status',
          durability: 'durable',
          visibility: 'operators',
          harness: o.kind,
          generation: 1,
          body: {
            t: 'session.started',
            machine: o.machine,
            kind: o.kind,
            instance: o.kind,
            version: o.version,
            hosting: o.observed ? 'terminal' : 'headless',
            adopted: o.observed === true,
          },
        });
      }
      if (o.observed) {
        w.gw.hub.append(key, {
          ts: ts + 2,
          level: 'detail',
          audience: 'status',
          durability: 'durable',
          visibility: 'operators',
          harness: 'observe',
          generation: 1,
          body: { t: 'session.bound', nativeId: `${o.machine}/${key}`, observe: { origin: 'terminal', input: 'none', answers: 'none', interrupt: 'none' } },
        });
      }
      if (o.plannedModel !== undefined) {
        w.gw.hub.append(key, {
          ts: ts + 3,
          level: 'detail',
          audience: 'status',
          durability: 'durable',
          visibility: 'operators',
          harness: o.kind,
          generation: 1,
          body: {
            t: 'turn.started',
            turnId: `t_${key}`,
            inputIds: [],
            replyRoute: null,
            run: { harness: o.kind, model: o.plannedModel, profile: 'default' },
          },
        });
      }
      if (o.modelId !== undefined) {
        w.gw.hub.append(key, {
          ts: ts + 4,
          level: 'detail',
          audience: 'status',
          durability: 'durable',
          visibility: 'operators',
          harness: o.kind,
          generation: 1,
          body: { t: 'session.ready', nativeId: `n_${key}`, model: o.modelId },
        });
      }
      if (o.ctx) {
        w.gw.hub.append(key, {
          ts: ts + 5,
          level: 'debug',
          audience: 'internal',
          durability: 'durable',
          visibility: 'operators',
          harness: o.kind,
          generation: 1,
          body: { t: 'usage', usage: { input_tokens: o.ctx.used }, context: o.ctx },
        });
      }
    };

    // 1. Hosted claude-code session reports 200k from SDK ("harness") on local machine.
    seed('s:hosted-cc-1', {
      machine: 'local',
      kind: 'claude-code',
      modelId: 'synthetic-cc-alpha',
      version: '2.1.322',
      ctx: { used: 30000, limit: 200000, limitSource: 'harness', updatedAt: 1000 },
    });

    // Observed claude-code session on the same machine with the exact same model id and NO limit gets `limitSource: "learned"`.
    seed('observe:m1/obs-cc-1', {
      machine: 'local',
      kind: 'claude-code',
      modelId: 'synthetic-cc-alpha',
      observed: true,
      ctx: { used: 84000, updatedAt: 2000 },
    });
    const infoObs = await c.sessionInfo({ sessionKey: 'observe:m1/obs-cc-1' });
    expect(infoObs.context).toEqual({ used: 84000, limit: 200000, limitSource: 'learned', updatedAt: 2000 });
    expect(errors(ContextUsage, infoObs.context)).toEqual([]);
    expect(formatContextUsage(infoObs.context!)).toBe('84k / 200k (42%, learned)');
    expect(formatInfoLines(infoObs)).toContain('context    84k / 200k (42%, learned)');
    const cliJson = JSON.parse((await cli(['info', 'observe:m1/obs-cc-1', '--json', '--socket', w.config.socketPath])).out) as SessionInfoAnswer;
    expect(cliJson.context).toEqual({ used: 84000, limit: 200000, limitSource: 'learned', updatedAt: 2000 });
    const cliText = (await cli(['info', 'observe:m1/obs-cc-1', '--socket', w.config.socketPath])).out;
    expect(cliText).toContain('context    84k / 200k (42%, learned)');

    // 2. Exact model id isolation: `[1m]` variant is NOT contaminated by `synthetic-cc-alpha` (gets 1M from marker -> "model"),
    //    and a different variant `synthetic-cc-beta` gets NO limit.
    seed('observe:m1/obs-cc-1m', {
      machine: 'local',
      kind: 'claude-code',
      modelId: 'synthetic-cc-alpha[1m]',
      observed: true,
      ctx: { used: 250000, updatedAt: 2100 },
    });
    expect((await c.sessionInfo({ sessionKey: 'observe:m1/obs-cc-1m' })).context).toEqual({
      used: 250000,
      limit: 1_000_000,
      limitSource: 'model',
      updatedAt: 2100,
    });
    seed('observe:m1/obs-cc-beta', {
      machine: 'local',
      kind: 'claude-code',
      modelId: 'synthetic-cc-beta',
      observed: true,
      ctx: { used: 50000, updatedAt: 2200 },
    });
    expect((await c.sessionInfo({ sessionKey: 'observe:m1/obs-cc-beta' })).context).toEqual({ used: 50000, updatedAt: 2200 });

    // 3. Never across harness kinds: codex with same exact model id on local does NOT inherit claude-code's learned window.
    seed('observe:m1/obs-codex-same-id', {
      machine: 'local',
      kind: 'codex',
      modelId: 'synthetic-cc-alpha',
      observed: true,
      ctx: { used: 40000, updatedAt: 2300 },
    });
    expect((await c.sessionInfo({ sessionKey: 'observe:m1/obs-codex-same-id' })).context).toEqual({ used: 40000, updatedAt: 2300 });

    // 4. Never across machines: remote machine `box-b` with same kind + model id does NOT inherit `local`'s learned window.
    seed('observe:m2/obs-cc-remote', {
      machine: 'box-b',
      kind: 'claude-code',
      modelId: 'synthetic-cc-alpha',
      observed: true,
      ctx: { used: 40000, updatedAt: 2400 },
    });
    expect((await c.sessionInfo({ sessionKey: 'observe:m2/obs-cc-remote' })).context).toEqual({ used: 40000, updatedAt: 2400 });

    // 5. Sanity guard (`used > learned.window`): a session whose occupancy exceeds the learned window skips the stale/mismatched limit.
    seed('observe:m1/obs-cc-big', {
      machine: 'local',
      kind: 'claude-code',
      modelId: 'synthetic-cc-alpha',
      observed: true,
      ctx: { used: 448439, updatedAt: 2500 },
    });
    const infoBig = await c.sessionInfo({ sessionKey: 'observe:m1/obs-cc-big' });
    expect(infoBig.context).toEqual({ used: 448439, updatedAt: 2500 });
    expect(infoBig.context).not.toHaveProperty('limit');
    expect(infoBig.context).not.toHaveProperty('limitSource');

    // 6. Newer harness report replaces older (and older out-of-order report does NOT overwrite newer); version recorded.
    seed('s:hosted-cc-2', {
      machine: 'local',
      kind: 'claude-code',
      modelId: 'synthetic-cc-alpha',
      version: '2.2.0',
      ctx: { used: 60000, limit: 1_000_000, limitSource: 'harness', updatedAt: 3000 },
    });
    seed('s:hosted-cc-old', {
      machine: 'local',
      kind: 'claude-code',
      modelId: 'synthetic-cc-alpha',
      version: '2.0.0',
      ctx: { used: 10000, limit: 100000, limitSource: 'harness', updatedAt: 500 },
    });
    expect(w.gw.index.learnedContextWindow('local', 'claude-code', 'synthetic-cc-alpha')).toEqual({
      machine: 'local',
      kind: 'claude-code',
      modelId: 'synthetic-cc-alpha',
      window: 1_000_000,
      reportedAt: 3000,
      harnessVersion: '2.2.0',
    });
    // Now `obs-cc-big` (used: 448439 <= 1_000_000) gets the updated 1M learned window!
    expect((await c.sessionInfo({ sessionKey: 'observe:m1/obs-cc-big' })).context).toEqual({
      used: 448439,
      limit: 1_000_000,
      limitSource: 'learned',
      updatedAt: 2500,
    });

    // 7. Non-harness sources ("model", "config", forged "learned") and unconfirmed planned aliases NEVER teach `learned_context_windows`.
    seed('s:from-model-src', {
      machine: 'local',
      kind: 'claude-code',
      modelId: 'synthetic-never-learn-1',
      ctx: { used: 10000, limit: 300000, limitSource: 'model', updatedAt: 4000 },
    });
    seed('s:from-forged-learned', {
      machine: 'local',
      kind: 'claude-code',
      modelId: 'synthetic-never-learn-2',
      ctx: { used: 10000, limit: 300000, limitSource: 'learned', updatedAt: 4050 },
    });
    seed('s:from-planned-only', {
      machine: 'local',
      kind: 'claude-code',
      plannedModel: 'unconfirmed-alias',
      ctx: { used: 10000, limit: 200000, limitSource: 'harness', updatedAt: 4100 },
    });
    expect(w.gw.index.learnedContextWindow('local', 'claude-code', 'synthetic-never-learn-1')).toBeUndefined();
    expect(w.gw.index.learnedContextWindow('local', 'claude-code', 'synthetic-never-learn-2')).toBeUndefined();
    expect(w.gw.index.learnedContextWindow('local', 'claude-code', 'unconfirmed-alias')).toBeUndefined();
    // Forged `limitSource: 'learned'` on a usage event drops `limit` too (never promoted to `'harness'`).
    expect((await c.sessionInfo({ sessionKey: 's:from-forged-learned' })).context).toEqual({ used: 10000, updatedAt: 4050 });

    // 7b. Hosted session where planned `turn.started.run.model` EQUALS harness-confirmed `session.ready.model` STILL learns!
    seed('s:hosted-same-plan-and-ready', {
      machine: 'local',
      kind: 'claude-code',
      plannedModel: 'synthetic-exact-pin',
      modelId: 'synthetic-exact-pin',
      version: '2.1.322',
      ctx: { used: 12000, limit: 256000, limitSource: 'harness', updatedAt: 4200 },
    });
    expect(w.gw.index.learnedContextWindow('local', 'claude-code', 'synthetic-exact-pin')).toEqual({
      machine: 'local',
      kind: 'claude-code',
      modelId: 'synthetic-exact-pin',
      window: 256000,
      reportedAt: 4200,
      harnessVersion: '2.1.322',
    });
    // Also verify reverse ordering (`session.ready` BEFORE `turn.started` with the same model) keeps confirmation,
    // and cross-kind non-default harness (`codex` on a `claude-code` defaultAgent daemon) never contaminates `claude-code`!
    seed('s:hosted-codex-nondefault', {
      machine: 'local',
      kind: 'codex',
      modelId: 'synthetic-codex-only',
      ctx: { used: 20000, limit: 475000, limitSource: 'harness', updatedAt: 4300 },
    });
    expect(w.gw.index.learnedContextWindow('local', 'codex', 'synthetic-codex-only')?.window).toBe(475000);
    expect(w.gw.index.learnedContextWindow('local', 'claude-code', 'synthetic-codex-only')).toBeUndefined();

    // 7c. Precedence check: harness > model marker > learned > config.
    // Even if a conflicting learned window exists for `synthetic-mark[1m]`, explicit bracketed marker wins.
    w.gw.index.recordLearnedContextWindow({
      machine: 'local',
      kind: 'claude-code',
      modelId: 'synthetic-mark[1m]',
      window: 200000,
      reportedAt: 4400,
    });
    seed('observe:m1/obs-mark-wins', {
      machine: 'local',
      kind: 'claude-code',
      modelId: 'synthetic-mark[1m]',
      observed: true,
      ctx: { used: 50000, updatedAt: 4401 },
    });
    expect((await c.sessionInfo({ sessionKey: 'observe:m1/obs-mark-wins' })).context).toEqual({
      used: 50000,
      limit: 1_000_000,
      limitSource: 'model',
      updatedAt: 4401,
    });
    // Direct `"harness"` report beats `"learned"` (475k learned vs 500k harness).
    seed('s:harness-beats-learned', {
      machine: 'local',
      kind: 'codex',
      modelId: 'synthetic-codex-only',
      ctx: { used: 50000, limit: 500000, limitSource: 'harness', updatedAt: 4500 },
    });
    expect((await c.sessionInfo({ sessionKey: 's:harness-beats-learned' })).context).toEqual({
      used: 50000,
      limit: 500000,
      limitSource: 'harness',
      updatedAt: 4500,
    });

    // 8. Survives daemon restart on the same SQLite database.
    await w.stop();
    const again = await daemon({
      dir: w.dir,
      raw: {
        harnesses: { cc: { use: 'claude-code' }, cx: { use: 'codex' } },
        agents: { dev: { harness: 'cc' } },
        defaultAgent: 'dev',
      },
    });
    const cAgain = await again.client();
    expect((await cAgain.sessionInfo({ sessionKey: 'observe:m1/obs-cc-1' })).context).toEqual({
      used: 84000,
      limit: 1_000_000,
      limitSource: 'learned',
      updatedAt: 2000,
    });
    expect(again.gw.index.learnedContextWindow('local', 'claude-code', 'synthetic-cc-alpha')).toMatchObject({
      window: 1_000_000,
      reportedAt: 3000,
      harnessVersion: '2.2.0',
    });
    // 9. Upgrade backfill: dropping `learned_context_windows` simulates upgrading an existing DB; reopening seeds it from `session_index`.
    again.gw.records.db.exec('DROP TABLE learned_context_windows');
    await again.stop();
    const upgraded = await daemon({
      dir: w.dir,
      raw: {
        harnesses: { cc: { use: 'claude-code' }, cx: { use: 'codex' } },
        agents: { dev: { harness: 'cc' } },
        defaultAgent: 'dev',
      },
    });
    expect(upgraded.gw.index.learnedContextWindow('local', 'claude-code', 'synthetic-cc-alpha')).toMatchObject({
      window: 1_000_000,
      reportedAt: 3000,
      harnessVersion: '2.2.0',
    });
    expect(upgraded.gw.index.learnedContextWindow('local', 'claude-code', 'synthetic-exact-pin')).toMatchObject({
      window: 256000,
      reportedAt: 4200,
      harnessVersion: '2.1.322',
    });
    expect(upgraded.gw.index.learnedContextWindow('local', 'claude-code', 'synthetic-never-learn-1')).toBeUndefined();
    await upgraded.stop();
    // 10. Precedence: `"learned"` beats operator `contextWindows` config.
    const wCfg = await daemon({
      dir: w.dir,
      raw: {
        harnesses: { cc: { use: 'claude-code' }, cx: { use: 'codex' } },
        agents: { dev: { harness: 'cc' } },
        defaultAgent: 'dev',
        contextWindows: {
          'claude-code:synthetic-exact-pin': 128000,
        },
      },
    });
    const cCfg = await wCfg.client();
    wCfg.gw.hub.append('observe:m1/obs-learned-over-cfg', {
      ts: 1_765_200_000_000,
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      visibility: 'operators',
      harness: 'claude-code',
      generation: 1,
      body: { t: 'session.placed', machine: 'local', kind: 'claude-code', cwd: '/tmp/demo' },
    });
    wCfg.gw.hub.append('observe:m1/obs-learned-over-cfg', {
      ts: 1_765_200_000_001,
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      visibility: 'operators',
      harness: 'claude-code',
      generation: 1,
      body: { t: 'session.ready', nativeId: 'n_loc', model: 'synthetic-exact-pin' },
    });
    wCfg.gw.hub.append('observe:m1/obs-learned-over-cfg', {
      ts: 1_765_200_000_002,
      level: 'debug',
      audience: 'internal',
      durability: 'durable',
      visibility: 'operators',
      harness: 'claude-code',
      generation: 1,
      body: { t: 'usage', usage: { input_tokens: 50000 }, context: { used: 50000, updatedAt: 5000 } },
    });
    expect((await cCfg.sessionInfo({ sessionKey: 'observe:m1/obs-learned-over-cfg' })).context).toEqual({
      used: 50000,
      limit: 256000,
      limitSource: 'learned',
      updatedAt: 5000,
    });
    await wCfg.stop();
  });

  it('warms catalog on startup for sessions() without session.info, matches ready:false entries, strips one effort the harness declares (any kind), and refuses conflicts #SI-8', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aio-ctx-cat-match-'));
    const listScript = join(dir, 'list.mjs');
    const resolveScript = join(dir, 'resolve.mjs');
    writeFileSync(
      listScript,
      `console.log(JSON.stringify([
        { name: 'cc-not-ready', harness: 'claude-code', model: 'synth-cc-base', contextWindow: 1000000, ready: false, why: 'gateway env differs' },
        { name: 'cc-1m-only', harness: 'claude-code', model: 'synth-cc-bare[1m]', contextWindow: 1000000, ready: false },
        { name: 'agy-one', harness: 'agy', model: 'synth-agy-high', contextWindow: 512000, ready: true },
        { name: 'agy-c-hi', harness: 'agy', model: 'synth-conflict-high', contextWindow: 512000, ready: true },
        { name: 'agy-c-lo', harness: 'agy', model: 'synth-conflict-low', contextWindow: 256000, ready: true },
        { name: 'synth-one', harness: 'synth-kind', model: 'synth-m-high', contextWindow: 640000, ready: true }
      ]));\n`,
    );
    writeFileSync(resolveScript, `console.log(JSON.stringify({ harness: 'agy', model: 'synth-agy-high', contextWindow: 512000 }));\n`);

    try {
      const w = await daemon({
        raw: {
          models: {
            list: [process.execPath, listScript],
            resolve: [process.execPath, resolveScript, '{name}'],
          },
        },
      });

      // The efforts its harness declares, as the executor reports them (`paneCaps.efforts`), also on a read-only terminal.
      const seedObs = (key: string, kind: string, modelId: string, used: number, efforts?: string[]) => {
        w.gw.hub.append(key, {
          ts: 1_765_300_000_000,
          level: 'detail',
          audience: 'status',
          durability: 'durable',
          visibility: 'operators',
          harness: kind,
          generation: 1,
          body: { t: 'session.placed', machine: 'local', kind, cwd: '/tmp/demo' },
        });
        w.gw.hub.append(key, {
          ts: 1_765_300_000_001,
          level: 'detail',
          audience: 'status',
          durability: 'durable',
          visibility: 'operators',
          harness: 'observe',
          generation: 1,
          body: { t: 'session.bound', nativeId: `m1/${key}`, observe: { origin: 'terminal', input: 'none', answers: 'none', interrupt: 'none', ...(efforts ? { paneCaps: { efforts } } : {}) } },
        });
        w.gw.hub.append(key, {
          ts: 1_765_300_000_002,
          level: 'detail',
          audience: 'status',
          durability: 'durable',
          visibility: 'operators',
          harness: kind,
          generation: 1,
          body: { t: 'session.ready', nativeId: `n_${key}`, model: modelId },
        });
        w.gw.hub.append(key, {
          ts: 1_765_300_000_003,
          level: 'debug',
          audience: 'internal',
          durability: 'durable',
          visibility: 'operators',
          harness: kind,
          generation: 1,
          body: { t: 'usage', usage: { input_tokens: used }, context: { used, updatedAt: 6000 } },
        });
      };

      seedObs('observe:m1/cc-nr', 'claude-code', 'synth-cc-base', 315000);
      seedObs('observe:m1/cc-no-strip', 'claude-code', 'synth-cc-bare', 120000);
      const agyEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];
      seedObs('observe:m1/agy-exact', 'agy', 'synth-agy-high', 200000, agyEfforts);
      seedObs('observe:m1/agy-xhigh', 'agy', 'synth-agy-xhigh', 210000, agyEfforts);
      seedObs('observe:m1/agy-bare', 'agy', 'synth-agy', 220000, agyEfforts);
      seedObs('observe:m1/agy-conflict-exact', 'agy', 'synth-conflict-high', 100000, agyEfforts);
      seedObs('observe:m1/agy-conflict-norm', 'agy', 'synth-conflict-xhigh', 100000, agyEfforts);
      // The same kind with no efforts declared: exact match only.
      seedObs('observe:m1/agy-undeclared', 'agy', 'synth-agy-xhigh', 230000);
      // Any kind that declares efforts is matched the same way (no harness named in the core).
      seedObs('observe:m1/synth-xhigh', 'synth-kind', 'synth-m-xhigh', 240000, ['high', 'xhigh']);
      // An effort it does not declare is part of the model id.
      seedObs('observe:m1/synth-other', 'synth-kind', 'synth-m-max', 250000, ['high', 'xhigh']);

      // Without ever calling `session.info`, startup warm-up populates `sessions()` with catalog windows!
      await until(() => w.gw.sessions().find((s) => s.sessionKey === 'observe:m1/cc-nr')?.context?.limit === 1_000_000, 5000);

      const byKey = (k: string) => w.gw.sessions().find((s) => s.sessionKey === k)?.context;
      // 1. `ready: false` catalog entry still supplies contextWindow (`limitSource: "model"`).
      expect(byKey('observe:m1/cc-nr')).toEqual({ used: 315000, limit: 1_000_000, limitSource: 'model', updatedAt: 6000 });
      // 2. `claude-code` never strips `[1m]` from catalog entries to match a bare model id.
      expect(byKey('observe:m1/cc-no-strip')).toEqual({ used: 120000, updatedAt: 6000 });
      // 3. Exact first, then ONE trailing `-<effort>` the session's harness declares is stripped from both ids.
      expect(byKey('observe:m1/agy-exact')).toEqual({ used: 200000, limit: 512000, limitSource: 'model', updatedAt: 6000 });
      expect(byKey('observe:m1/agy-xhigh')).toEqual({ used: 210000, limit: 512000, limitSource: 'model', updatedAt: 6000 });
      expect(byKey('observe:m1/agy-bare')).toEqual({ used: 220000, limit: 512000, limitSource: 'model', updatedAt: 6000 });
      expect(byKey('observe:m1/agy-undeclared')).toEqual({ used: 230000, updatedAt: 6000 });
      expect(byKey('observe:m1/synth-xhigh')).toEqual({ used: 240000, limit: 640000, limitSource: 'model', updatedAt: 6000 });
      expect(byKey('observe:m1/synth-other')).toEqual({ used: 250000, updatedAt: 6000 });
      // 4. Exact match wins even when another suffix has a different window; normalized match across conflicting windows refuses to guess.
      expect(byKey('observe:m1/agy-conflict-exact')).toEqual({ used: 100000, limit: 512000, limitSource: 'model', updatedAt: 6000 });
      expect(byKey('observe:m1/agy-conflict-norm')).toEqual({ used: 100000, updatedAt: 6000 });
      expect(byKey('observe:m1/agy-conflict-norm')).not.toHaveProperty('limit');
      expect(byKey('observe:m1/agy-conflict-norm')).not.toHaveProperty('limitSource');

      await w.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
