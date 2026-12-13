import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { execCid, type SessionCheckpointAnswer } from '@agents-io/protocol';
import { FakeHost, bid, input, quietLog, setup, startExecutor } from './helpers.js';

it('keeps checkpoint bytes on the executor and rejects a request outside its configured workspace', async () => {
  const host = new FakeHost();
  const s = setup(await host.ready());
  const file = join(s.work, 'calls.jsonl');
  const cfg = JSON.parse(readFileSync(s.configPath, 'utf8'));
  cfg.harnesses.fake.env.RECORD = file;
  writeFileSync(s.configPath, JSON.stringify(cfg));
  execFileSync('git', ['init', '-q'], { cwd: s.work });
  const executor = await startExecutor({ stateDir: s.stateDir, configPath: s.configPath, log: quietLog([]) });
  const b = bid('a'), turnId = 't_recorded';
  let count = 0;
  const query = async (args: Record<string, unknown>) => {
    const qid = 'q_' + ++count;
    host.send({ t: 'q', qid, op: 'workspace.checkpoint', args: { cwd: s.work, turns: [turnId], action: 'preview', ...args } });
    const frame = await host.waitFor(() => host.link.frames.find(f => f.t === 'qr' && f.qid === qid));
    if (frame.t !== 'qr') throw new Error('invalid query response');
    return frame;
  };
  try {
    expect((await host.hello()).exec.features).toContain('workspace.checkpoint');
    host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });
    const opened = await host.cmd({ cid: execCid.open(b, 1, 1), n: 1, op: 'open', bid: b, gen: 1, he: 1, harness: 'fake', run: { harness: 'fake', model: 'm', profile: 'default' } });
    expect(opened.ok).toBe(true);
    const before = readFileSync(file, 'utf8');
    const turn = await host.cmd({ cid: execCid.startTurn(turnId), n: 2, op: 'startTurn', bid: b, gen: 1, he: 1,
      esid: (opened.value as { esid: string }).esid, turnId, inputs: [input('i1', 'edit this file')] });
    expect(turn.ok).toBe(true);
    await host.waitFor(() => host.evs(b).find(f => f.e.body.t === 'turn.completed'));
    expect(await query({ cwd: s.base })).toMatchObject({ ok: false, error: { code: 'cwd_refused' } });
    const plan = await query({});
    expect(plan).toMatchObject({ ok: true, value: { captured: 1, files: [{ path: 'calls.jsonl' }] } });
    expect(JSON.stringify(plan)).not.toContain('edit this file');
    expect(readFileSync(file, 'utf8')).not.toBe(before);
    const preview = (plan.value as SessionCheckpointAnswer).preview;
    expect(await query({ action: 'restore', preview, opId: 'op', files: ['calls.jsonl'] })).toMatchObject({ ok: true, value: { applied: ['calls.jsonl'] } });
    expect(readFileSync(file, 'utf8')).toBe(before);
  } finally {
    await executor.stop();
    await host.close();
    rmSync(s.base, { recursive: true, force: true });
  }
}, 20_000);
