import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContextUsage, SessionInfo, SessionInfoAnswer, SessionResolvedState, errors, type ContextUsage as ContextUsageType } from '@agents-io/protocol';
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
    expect(FEATURES).toContain('session.state');
    expect(await c.features()).toContain('session.context');
    expect(await c.features()).toContain('session.state');

    await c.input('s:ctx', 'first');
    await until(() => w.gw.sessions().find((x) => x.sessionKey === 's:ctx')?.state === 'idle');

    const s1 = w.gw.sessions().find((x) => x.sessionKey === 's:ctx')!;
    expect(errors(SessionInfo, s1)).toEqual([]);
    expect(s1.context).toEqual({ used: 42300, limit: 200000, updatedAt: 1764830000000 });
    expect(errors(ContextUsage, s1.context)).toEqual([]);
    expect(s1.resolvedState).toMatchObject({ phase: 'idle' });
    expect(errors(SessionResolvedState, s1.resolvedState)).toEqual([]);

    const info1 = await c.sessionInfo({ sessionKey: 's:ctx' });
    expect(errors(SessionInfoAnswer, info1)).toEqual([]);
    expect(info1.context).toEqual({ used: 42300, limit: 200000, updatedAt: 1764830000000 });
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
    expect(formatContextUsage(s2.context!)).toBe('18.5k tokens');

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
});
