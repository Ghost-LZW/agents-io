import { describe, expect, it } from 'vitest';
import type { ExecutorHost } from '../src/host.js';
import { applyRunOnMachine } from '../src/feature.js';

/*
 * A model, effort or mode chosen from the host is typed into the session's idle terminal at once (executor
 * feature `run.apply`, command `applyRun`): sent only to an executor that lists the feature, never queued
 * for an away machine, and an unanswered one is `deferred` (typed before the next message).
 */

function hostOf(o: { features: string[]; live?: boolean; answer?: unknown }) {
  const sent: Record<string, unknown>[] = [];
  let answer: ((r: unknown) => void) | undefined;
  const host = {
    machine: () => ({ name: 'box-a', machine_id: 'm1', state: 'approved' }),
    isLive: () => o.live ?? true,
    execInfo: () => ({ features: o.features }),
    result: () => new Promise((r) => (answer = r)),
    lastGen: () => 3,
    enqueue: (bid: string, op: string, cid: string, body: Record<string, unknown>) => {
      sent.push({ bid, op, ...body });
      if (o.answer !== undefined) queueMicrotask(() => answer?.(o.answer));
      void cid;
    },
    pump: () => {},
    abandonCommand: (bid: string) => void sent.push({ abandoned: bid }),
  } as unknown as ExecutorHost;
  return { host, sent };
}

describe('applyRunOnMachine', () => {
  it('sends applyRun on the binding\'s order to an executor that lists run.apply and answers its state', async () => {
    const { host, sent } = hostOf({ features: ['query', 'run.apply'], answer: { t: 'res', ok: true, value: { state: 'applied' } } });
    expect(await applyRunOnMachine(host, 'box-a', 'b1', { model: 'opus-x', effort: 'high' })).toEqual({ state: 'applied' });
    expect(sent).toEqual([{ bid: 'b1', op: 'applyRun', gen: 3, run: { model: 'opus-x', effort: 'high' } }]);
    const { host: h2 } = hostOf({ features: ['run.apply'], answer: { t: 'res', ok: true, value: { state: 'deferred' } } });
    expect(await applyRunOnMachine(h2, 'box-a', 'b1', { mode: 'plan' })).toEqual({ state: 'deferred' });
  });

  it('an executor without the feature is sent nothing (unsupported, executor_too_old); an away machine is never queued; a refusal is thrown with its code; no answer in time is deferred', async () => {
    const old = hostOf({ features: ['query', 'pane.close'] });
    await expect(applyRunOnMachine(old.host, 'box-a', 'b1', { model: 'x' })).rejects.toMatchObject({ code: 'unsupported', detail: { reason: 'executor_too_old' } });
    expect(old.sent).toEqual([]);
    const away = hostOf({ features: ['run.apply'], live: false });
    await expect(applyRunOnMachine(away.host, 'box-a', 'b1', { model: 'x' })).rejects.toMatchObject({ code: 'unreachable' });
    expect(away.sent).toEqual([]);
    const refused = hostOf({ features: ['run.apply'], answer: { t: 'res', ok: false, error: { code: 'input_unavailable', message: 'read only' } } });
    await expect(applyRunOnMachine(refused.host, 'box-a', 'b1', { model: 'x' })).rejects.toMatchObject({ code: 'input_unavailable', message: 'read only' });
    const silent = hostOf({ features: ['run.apply'], answer: null });
    // `result` never settles unless answered: a short wait gives up.
    expect(await applyRunOnMachine(silent.host, 'box-a', 'b1', { model: 'x' }, 5)).toEqual({ state: 'deferred' });
  });
});
