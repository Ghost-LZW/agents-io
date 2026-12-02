import { describe, expect, it } from 'vitest';
import type { ChainExplanation, RouteExplanation } from '@agents-io/protocol';
import { agentInput } from '@agents-io/session';
import { formatExplainNotes } from '../src/cli.js';
import { resolveConfig } from '../src/defaults.js';
import { cli } from './cli-helpers.js';
import { daemon, until } from './helpers.js';

const answer = async (t: { emit: (b: { t: 'text.snapshot'; text: string; final: true }, o: { audience: 'answer' }) => void }) => {
  t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
};

describe('Wave 1 foundation (daemon/kernel/CLI integration)', () => {
  it('config schema accepts policy.loopGuard.mode enforce/observe and rejects invalid modes', () => {
    const ok1 = resolveConfig({ policy: { loopGuard: { mode: 'observe', maxHops: 4 } } }, { env: {}, baseDir: '/tmp' });
    expect(ok1.policy.loopGuard).toEqual({ mode: 'observe', maxHops: 4 });
    const ok2 = resolveConfig({ policy: { loopGuard: { mode: 'enforce' } } }, { env: {}, baseDir: '/tmp' });
    expect(ok2.policy.loopGuard).toEqual({ mode: 'enforce' });
    expect(() => resolveConfig({ policy: { loopGuard: { mode: 'invalid' } } }, { env: {}, baseDir: '/tmp' })).toThrow(/invalid config/);
  });

  it('Gateway observe mode logs would_limit, persists to daemon_causes across restart, surfaces stats, and renders clearly in aio explain', async () => {
    const logs: Array<{ level: string; msg: string }> = [];
    const w = await daemon({
      raw: { policy: { owners: ['fake:alice'], agentAccounts: ['fake:peerbot'], loopGuard: { maxHops: 2, pair: { maxTurns: 1 }, mode: 'observe' } } },
      script: answer,
      gateway: { logger: (level, msg) => void logs.push({ level, msg }) },
    });

    // Root turn from owner
    const r = await w.chat.inject({ sender: { channelUserId: 'alice', evidence: 'platform_signed' }, text: 'start' });
    const senderKey = 'fake:default:c1';
    const turnId = await until(() => w.gw.hub.log.read(senderKey, 0).find((e) => e.body.t === 'turn.started')?.turnId);
    await w.gw.lane(senderKey).whenIdle();

    // Over-hop agent input in observe mode: NOT stopped, starts a turn!
    const deep = agentInput({
      inputId: 'obs_deep1',
      turn: { from: { agent: 'default', sessionKey: senderKey }, turnId, provenance: { external: false, watched: false, group: false, cause: { hop: 2, chain: r.inputId!, rootPrincipal: 'fake:alice' } } },
      content: [{ type: 'text', text: 'over hop in observe mode' }],
      replyRoute: null,
    });
    expect(deep.source).toEqual({ kind: 'agent_send', chainId: r.inputId, hop: 3 });

    const cmdRes = await w.gw.lane('obs-target').command({ type: 'input', sessionKey: 'obs-target', input: deep, mode: 'queue' });
    await w.gw.lane('obs-target').whenIdle();
    expect(cmdRes).toEqual({ ok: true, disposition: 'new_turn' });
    expect(w.gw.hub.log.read('obs-target', 0).some((e) => e.body.t === 'turn.started')).toBe(true);

    // Log mentions would_limit, tripped, hop, limit, inputId
    const warnLine = logs.find((l) => l.msg.includes('would_limit') && l.msg.includes('obs_deep1'));
    expect(warnLine).toBeDefined();
    expect(warnLine!.msg).toContain('tripped=hops');
    expect(warnLine!.msg).toContain('hop=3');
    expect(warnLine!.msg).toContain('limit=2');

    // Gateway stats & adminStatus surface observe counters
    expect(w.gw.loopGuardStats()).toEqual({ mode: 'observe', observed: { total: 1, hops: 1, pair: 0 } });
    expect(w.gw.adminStatus().loopGuard).toEqual({ mode: 'observe', observed: { total: 1, hops: 1, pair: 0 } });

    // Persisted in daemon_causes and explainable via CLI (both with and without --chain)
    const exDirect = await cli(['explain', '--socket', w.config.socketPath, 'obs_deep1']);
    expect(exDirect.code).toBe(0);
    const parsedDirect = JSON.parse(exDirect.out) as ChainExplanation;
    expect(parsedDirect.links[0]!.loopGuard).toMatchObject({ tripped: 'hops', hop: 3, limit: 2, wouldLimit: true });
    expect(exDirect.err).toContain('would_limit');
    expect(exDirect.err).toContain('NOT stopped');

    // Channel input explain via CLI shows source in JSON and stderr summary
    const exRoot = await cli(['explain', '--socket', w.config.socketPath, r.inputId!]);
    expect(exRoot.code).toBe(0);
    const parsedRoot = JSON.parse(exRoot.out) as RouteExplanation;
    expect(parsedRoot.source).toMatchObject({ kind: 'channel', channel: { id: 'fake', kind: 'dm' } });
    expect(exRoot.err).toContain('source: channel');

    // Survives daemon restart
    await w.stop();
    const w2 = await daemon({ dir: w.dir });
    const afterRestart = w2.gw.explain('obs_deep1', true);
    expect(afterRestart.ok).toBe(true);
    if (afterRestart.ok) {
      expect((afterRestart.value as ChainExplanation).links[0]!.loopGuard).toMatchObject({ tripped: 'hops', hop: 3, limit: 2, wouldLimit: true });
    }
  });

  it('formatExplainNotes renders source and observe vs enforce loopGuard cleanly', () => {
    const notes = formatExplainNotes({
      inputId: 'in_x',
      tableVersions: ['v1'],
      matched: [],
      principal: 'fake:alice',
      evidence: 'platform_signed',
      source: { kind: 'webhook', channel: { id: 'http-webhook', kind: 'dm' }, webhook: 'deploy' },
      loopGuard: { tripped: 'pair', peer: 'agent:a', count: 10, limit: 10, wouldLimit: true, sessionKey: 's1' },
    });
    expect(notes).toHaveLength(2);
    expect(notes[0]).toContain('source: webhook');
    expect(notes[0]).toContain('webhook=deploy');
    expect(notes[1]).toContain('would_limit');
    expect(notes[1]).toContain('NOT stopped');
    expect(notes[1]).toContain('peer=agent:a');
  });
});
