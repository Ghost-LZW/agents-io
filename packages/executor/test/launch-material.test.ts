import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { execCid, type HarnessEvent } from '@agents-io/protocol';
import { CLAUDE_CODE_LAUNCH_MATERIAL } from '@agents-io/harness-claude-code';
import { CODEX_LAUNCH_MATERIAL } from '@agents-io/harness-codex';
import { evFrame } from '../src/bindings.js';
import { type RunningExecutor } from '../src/executor.js';
import type { EvRecord } from '../src/journal.js';
import { FakeHost, startExecutor, HOST_ID, bid, calls, input, quietLog, setup } from './helpers.js';

/*
 * Launch material on an executor (docs/design/launch-material; INVARIANTS PL-12): the machine's
 * `launchMaterial` section is asked at each launch here and its instructions go after the host's
 * into the harness's open; the host gets the rev and the ignored names, never the text. The fake
 * harness (the bridge kind) stands in for Claude Code and Codex: its instance's kind is set to theirs
 * after the config loads, so the open arguments it records are what those adapters would get.
 */

let cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c().catch(() => undefined);
  cleanup = [];
});

const readFileSafe = (p: string) => {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return '';
  }
};

function filesUnder(dir: string): string {
  let out = '';
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    out += statSync(p).isDirectory() ? filesUnder(p) : readFileSafe(p);
  }
  return out;
}

async function start(features: string[], extra: Record<string, unknown>) {
  const host = new FakeHost();
  host.features = features;
  cleanup.push(() => host.close());
  const url = await host.ready();
  const s = setup(url, extra);
  const logs: string[] = [];
  const exec: RunningExecutor = await startExecutor({ stateDir: s.stateDir, configPath: s.configPath, log: quietLog(logs), timers: { backoffMinMs: 50, backoffMaxMs: 200, refusedMs: 400 } });
  cleanup.push(() => exec.stop());
  await host.hello();
  host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });
  const rt = exec.runtimes.get(HOST_ID)! as unknown as { cfg: { instances: Map<string, { kind: string; module: Record<string, unknown> }>; launchMaterial?: Record<string, unknown> } };
  // The fake stands in for a kind: its kind and that kind's module declaration of launch material.
  const kind = (k: 'codex' | 'claude-code') => {
    const inst = rt.cfg.instances.get('fake')!;
    inst.kind = k;
    inst.module = { ...inst.module, launchMaterial: k === 'codex' ? CODEX_LAUNCH_MATERIAL : CLAUDE_CODE_LAUNCH_MATERIAL };
  };
  const open = (b: string, gen: number, o: Record<string, unknown> = {}) => host.cmd({ cid: execCid.open(b, 1, gen), n: gen, op: 'open', bid: b, gen, he: 1, harness: 'fake', run: { harness: 'h', model: 'model-x', profile: 'default' }, ...o });
  const turn = (b: string, n: number, turnId: string, text: string) => host.cmd({ cid: execCid.startTurn(turnId), n, op: 'startTurn', bid: b, gen: 1, he: 1, turnId, inputs: [input(`in_${n}`, text)] });
  const completed = (b: string, turnId: string) => host.waitFor(() => host.evs(b).find((e) => e.e.body.t === 'turn.completed' && (e.e.body as { turnId?: string }).turnId === turnId));
  return { host, s, exec, logs, rt, kind, open, turn, completed };
}

describe('launch material on an executor', () => {
  it("a Codex or Claude Code launch gets the file's text after the host's instructions (Claude Code also LAUNCH_MATERIAL_REV, Codex no env); the host gets the rev, never the text: not in a frame, a log line or the journal #PL-12", async () => {
    const marker = `house-rule-${randomUUID()}`;
    const y0 = setup('ws://127.0.0.1:1/executor');
    const md = join(y0.base, 'launch.md');
    writeFileSync(md, `${marker}\n`);
    const y = await start(['respond', 'launch.material'], { launchMaterial: { file: md } });
    y.kind('codex');
    const A = bid('a');
    expect(await y.open(A, 1, { instructions: 'OWN' })).toMatchObject({ ok: true, value: { mode: 'opened' } });
    const codexOpen = calls(y.s.record).find((c) => c.call === 'open')!;
    expect(codexOpen.instructions).toBe(`OWN\n\n${marker}\n`);
    expect(codexOpen.env).toBeUndefined();
    const ev = await y.host.waitFor(() => y.host.evs(A).find((e) => e.e.body.t === 'launch.material'));
    expect(ev.e.body).toEqual({ t: 'launch.material', state: 'applied', source: 'file', rev: expect.stringMatching(/^sha256:[0-9a-f]{16}$/), bytes: marker.length + 1 });
    const rev = (ev.e.body as { rev: string }).rev;

    y.kind('claude-code');
    const B = bid('b');
    expect(await y.open(B, 1)).toMatchObject({ ok: true });
    const claudeOpen = calls(y.s.record).filter((c) => c.call === 'open')[1]!;
    expect(claudeOpen.instructions).toBe(`${marker}\n`);
    expect(claudeOpen.env).toEqual({ LAUNCH_MATERIAL_REV: rev });

    // The file goes away: the next launch opens as without it, with one notice per reason.
    rmSync(md);
    // Another directory: another request (an answer is reused 10 s for the same one).
    const sub = join(y.s.work, 'sub');
    mkdirSync(sub);
    const C = bid('c');
    expect(await y.open(C, 1, { instructions: 'OWN', cwd: sub })).toMatchObject({ ok: true });
    const plain = calls(y.s.record).filter((c) => c.call === 'open')[2]!;
    expect(plain.instructions).toBe('OWN');
    expect(plain.env).toBeUndefined();
    await y.host.waitFor(() => y.host.evs(C).find((e) => e.e.body.t === 'notice'));
    expect(y.host.evs(C).map((e) => e.e.body)).toEqual(
      expect.arrayContaining([
        { t: 'launch.material', state: 'skipped', source: 'file', reason: 'file', message: 'the launch material file cannot be read (ENOENT)' },
        { t: 'notice', code: 'launch_material', message: 'launch material skipped (file): the launch material file cannot be read (ENOENT); the agent started without it' },
      ]),
    );
    // Opened again (a new generation, no esid: a launch): the same reason says no second notice.
    expect(await y.open(C, 2, { instructions: 'OWN', cwd: sub })).toMatchObject({ ok: true, value: { mode: 'rebuilt' } });
    await y.host.waitFor(() => y.host.evs(C).filter((e) => e.e.body.t === 'launch.material').length >= 2 && true);
    expect(y.host.evs(C).filter((e) => e.e.body.t === 'notice' && (e.e.body as { code: string }).code === 'launch_material')).toHaveLength(1);

    // onFail refuse: the open fails with the stable code and nothing opens.
    y.rt.cfg.launchMaterial!.onFail = 'refuse';
    const opens = calls(y.s.record).filter((c) => c.call === 'open').length;
    const D = bid('d');
    expect(await y.open(D, 1)).toMatchObject({ ok: false, error: { code: 'launch_material_failed', retryable: false, detail: { reason: 'file' } } });
    expect(calls(y.s.record).filter((c) => c.call === 'open')).toHaveLength(opens);

    await y.exec.stop();
    for (const [what, text] of [
      ['frames', JSON.stringify(y.host.all())],
      ['logs', y.logs.join('\n')],
      ['state', filesUnder(y.s.stateDir)],
    ] as const) expect(text.includes(marker), what).toBe(false);
  });

  it('a host that does not list launch.material gets nothing it does not know: the outcome as a debug notice and the skip notice, both coded other; without the section an open is exactly as before #PL-12', async () => {
    const x = await start(['respond'], { launchMaterial: { file: '/nonexistent/launch.md' } });
    x.kind('claude-code');
    const A = bid('e');
    expect(await x.open(A, 1, { instructions: 'OWN' })).toMatchObject({ ok: true });
    await x.host.waitFor(() => x.host.evs(A).filter((e) => e.e.body.t === 'notice').length >= 2 && true);
    expect(x.host.evs(A).map((e) => e.e.body.t)).not.toContain('launch.material');
    const notices = x.host.evs(A).filter((e) => e.e.body.t === 'notice');
    expect(notices.map((e) => [e.e.level, e.e.audience, e.e.body])).toEqual([
      ['debug', 'internal', { t: 'notice', code: 'other', message: 'launch material skipped (file)' }],
      ['primary', 'status', { t: 'notice', code: 'other', message: expect.stringMatching(/^launch material skipped \(file\): /) }],
    ]);

    const y = await start(['respond', 'launch.material'], {});
    y.kind('claude-code');
    const B = bid('f');
    expect(await y.open(B, 1, { instructions: 'OWN' })).toMatchObject({ ok: true });
    const open = calls(y.s.record).find((c) => c.call === 'open')!;
    expect(open.instructions).toBe('OWN');
    expect(open.env).toBeUndefined();
    await new Promise((r) => setTimeout(r, 200));
    expect(y.host.evs(B).map((e) => e.e.body.t)).not.toContain('launch.material');
    expect(y.host.evs(B).map((e) => e.e.body.t)).not.toContain('notice');
  });

  it('a headless binding whose harness died is rebuilt by its next turn: asked again and appended again; a skip is noticed once per reason across rebuilds #PL-12', async () => {
    const marker = `house-rule-${randomUUID()}`;
    const y0 = setup('ws://127.0.0.1:1/executor');
    const md = join(y0.base, 'launch.md');
    writeFileSync(md, `${marker}\n`);
    const y = await start(['respond', 'launch.material'], { launchMaterial: { file: md } });
    y.kind('claude-code');
    const A = bid('g');
    const outcomes = (b: string) => y.host.evs(b).filter((e) => e.e.body.t === 'launch.material').map((e) => e.e.body as { state: string; reason?: string });
    expect(await y.open(A, 1, { instructions: 'OWN' })).toMatchObject({ ok: true });
    expect(await y.turn(A, 2, 'turn_1', 'die')).toMatchObject({ ok: true });
    await y.completed(A, 'turn_1');
    await y.host.waitFor(() => y.host.evs(A).find((e) => e.closed));
    expect(await y.turn(A, 3, 'turn_2', 'hello')).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await y.completed(A, 'turn_2');
    const opens = calls(y.s.record).filter((c) => c.call === 'open');
    expect(opens).toHaveLength(2);
    for (const o of opens) expect(o.instructions).toBe(`OWN\n\n${marker}\n`);
    expect(outcomes(A).map((o) => o.state)).toEqual(['applied', 'applied']);

    // Another directory and the file gone: skipped at the open and at each rebuild, one notice.
    rmSync(md);
    const sub = join(y.s.work, 'sub2');
    mkdirSync(sub);
    const C = bid('h');
    expect(await y.open(C, 1, { instructions: 'OWN', cwd: sub })).toMatchObject({ ok: true });
    for (const [n, id] of [[2, 'turn_3'], [4, 'turn_5']] as const) {
      expect(await y.turn(C, n, id, 'die')).toMatchObject({ ok: true });
      await y.completed(C, id);
      await y.host.waitFor(() => y.host.evs(C).filter((e) => e.closed).length >= (n === 2 ? 1 : 2) && true);
      expect(await y.turn(C, n + 1, `turn_${n + 2}x`, 'hello')).toMatchObject({ ok: true, value: { state: 'accepted' } });
      await y.completed(C, `turn_${n + 2}x`);
    }
    expect(outcomes(C).map((o) => [o.state, o.reason])).toEqual([['skipped', 'file'], ['skipped', 'file'], ['skipped', 'file']]);
    expect(y.host.evs(C).filter((e) => e.e.body.t === 'notice' && (e.e.body as { code: string }).code === 'launch_material')).toHaveLength(1);
    // The log line says the reason, never the notice's text.
    expect(y.logs.filter((l) => l.includes('launch material skipped (file)')).every((l) => !l.includes('cannot be read'))).toBe(true);
  }, 20_000);

  it('what a host gets is decided at each send: an outcome journaled for a host that listed the feature is sent to one that does not (rolled back meanwhile) as a notice coded other, at its place #PL-12', () => {
    const e = (body: Record<string, unknown>, level: HarnessEvent['level'] = 'detail'): EvRecord => ({ k: 'ev', bid: 'b_x', esid: 'e_x', gen: 1, x: 7, cls: 'A', e: { ts: 1, level, audience: 'status', durability: 'durable', body } as HarnessEvent }) as EvRecord;
    const outcome = e({ t: 'launch.material', state: 'applied', source: 'file', rev: 'sha256:0123456789abcdef', bytes: 3 });
    const skip = e({ t: 'notice', code: 'launch_material', message: 'launch material skipped (file): x' }, 'primary');
    const other = e({ t: 'notice', code: 'model_warn', message: 'm' });
    const now = new Set(['respond', 'launch.material']);
    expect(evFrame(outcome, now).e).toBe(outcome.e);
    expect(evFrame(skip, now).e).toBe(skip.e);
    const old = new Set(['respond']);
    expect(evFrame(outcome, old)).toMatchObject({ x: 7, e: { level: 'debug', audience: 'internal', body: { t: 'notice', code: 'other', message: 'launch material applied (rev sha256:0123456789abcdef)' } } });
    expect(evFrame(skip, old)).toMatchObject({ x: 7, e: { level: 'primary', body: { t: 'notice', code: 'other', message: 'launch material skipped (file): x' } } });
    expect(evFrame(other, old).e).toBe(other.e);
  });
});
